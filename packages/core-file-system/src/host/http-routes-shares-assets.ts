import { BoundedMap } from '@biu/web-client/cache'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { constants as zlibConstants, createBrotliCompress, createGzip } from 'node:zlib'
import type { RouteContext } from '@biu/types/http'
import type { Context } from 'cordis'
import {
  currentAccountId,
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import { clientIp, getAccountService } from '@biu/host-account'
import { getRuntimePolicy, resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { getPluginStorePort } from '@biu/host-runtime/ports'
import { hostPluginDevDir, hostPluginDir, hostPluginVersionsDir } from '@biu/host-runtime/env'
import { DATABASE_CHANNEL, databaseChannelPayload } from '@biu/type-file-system'
import {
  VIEWS_COLLECTION_PATH,
  isIndexCollection,
  isPersonalOnlyCollection,
  normalizeCollectionPath,
} from '../paths.ts'
import { isSharePluginId } from '../share-resources.ts'
import {
  AssetConflictError,
  assetContentDisposition,
  isHashedAssetName,
  mimeOfAsset,
  parseIfMatch,
  type OpenedAsset,
} from './assets-store.ts'
import { buildShareSnapshot, computeViewPublicStats, parseViewShareRecordId } from './share-payload.ts'
import { publicShareUrl } from './share-origin.ts'
import { readSharePluginWebJsAsync, zipSharePluginSourceAsync } from './share-plugin-pack.ts'
import type { SharesStore } from './shares-store.ts'
import { splitPath } from './db-query-helpers.ts'
import {
  ASSET_COMPRESS_MIN_BYTES,
  encodeAssetPayloadAsync,
  isCompressibleAssetType,
  matchesHttpEtag,
  mergeVaryHeader,
  negotiateAssetEncoding,
  type DatabaseHttpRouteContext,
} from './http-routes-shared.ts'

function parseByteRange(
  rangeHeader: string | string[] | undefined,
  totalSize: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  const raw = (Array.isArray(rangeHeader) ? rangeHeader[0] : String(rangeHeader ?? '')).trim()
  if (!raw || !raw.startsWith('bytes=')) return null
  const spec = raw.slice('bytes='.length).split(',')[0]?.trim() ?? ''
  if (!spec || !spec.includes('-')) return null
  const [rawStart, rawEnd] = spec.split('-', 2)
  if (totalSize <= 0) return 'unsatisfiable'
  let start: number
  let end: number
  if (!rawStart && rawEnd) {
    const suffix = Number(rawEnd)
    if (!Number.isInteger(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Number(rawEnd) : totalSize - 1
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
      return 'unsatisfiable'
    }
    end = Math.min(end, totalSize - 1)
  }
  return { start, end }
}

const MAX_BUFFERED_ASSET_COMPRESS_BYTES = 4 * 1024 * 1024

function destroyReadableStream(stream: NodeJS.ReadableStream) {
  if ('destroy' in stream && typeof (stream as { destroy?: unknown }).destroy === 'function') {
    ;(stream as NodeJS.ReadableStream & { destroy: () => void }).destroy()
  }
}

async function sendOpenedAsset(
  route: { req: IncomingMessage; res: import('node:http').ServerResponse },
  asset: OpenedAsset,
  baseHeaders: Record<string, string>,
): Promise<void> {
  const quotedEtag = `"${asset.etag}"`
  if (asset.kind === 'not-modified' || matchesHttpEtag(route.req.headers['if-none-match'], quotedEtag)) {
    route.res.writeHead(304, {
      ...baseHeaders,
      etag: quotedEtag,
    })
    route.res.end()
    return
  }
  const range = parseByteRange(route.req.headers.range, asset.size)
  if (range === 'unsatisfiable') {
    route.res.writeHead(416, {
      ...baseHeaders,
      'content-range': `bytes */${asset.size}`,
      'accept-ranges': 'bytes',
      etag: quotedEtag,
    })
    route.res.end()
    return
  }
  const isPartial = range !== null
  const start = range ? range.start : 0
  const end = range ? range.end : Math.max(0, asset.size - 1)
  const contentLength = asset.size === 0 ? 0 : end - start + 1
  const acceptEncoding = route.req.headers['accept-encoding']
  const wantCompress =
    !isPartial &&
    asset.size >= ASSET_COMPRESS_MIN_BYTES &&
    isCompressibleAssetType(asset.type) &&
    negotiateAssetEncoding(acceptEncoding) !== null

  if (wantCompress && (asset.kind === 'buffer' || asset.size <= MAX_BUFFERED_ASSET_COMPRESS_BYTES)) {
    const rawBuf = asset.kind === 'buffer' ? asset.bytes : await readFile(asset.filePath)
    const { body: outBuf, encoding } = await encodeAssetPayloadAsync(rawBuf, asset.type, acceptEncoding, {
      cacheKey: `asset:${asset.etag}`,
    })
    const headers: Record<string, string> = {
      ...baseHeaders,
      'content-type': asset.type,
      'content-length': String(outBuf.length),
      'accept-ranges': 'bytes',
      etag: quotedEtag,
      ...(encoding
        ? {
            'content-encoding': encoding,
            vary: mergeVaryHeader(baseHeaders.vary ?? baseHeaders.Vary, 'Accept-Encoding'),
          }
        : {}),
    }
    route.res.writeHead(200, headers)
    route.res.end(outBuf)
    return
  }

  const canPipe = typeof route.res.on === 'function' && typeof route.res.write === 'function'
  if (wantCompress && asset.kind === 'file' && canPipe) {
    const encoding = negotiateAssetEncoding(acceptEncoding)!
    const headers: Record<string, string> = {
      ...baseHeaders,
      'content-type': asset.type,
      'content-encoding': encoding,
      vary: mergeVaryHeader(baseHeaders.vary ?? baseHeaders.Vary, 'Accept-Encoding'),
      'accept-ranges': 'bytes',
      etag: quotedEtag,
    }
    route.res.writeHead(200, headers)
    await new Promise<void>((resolve, reject) => {
      const stream = asset.createStream()
      const compressor =
        encoding === 'br'
          ? createBrotliCompress({
              params: {
                [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
                [zlibConstants.BROTLI_PARAM_QUALITY]: 3,
              },
            })
          : createGzip({ level: 5 })
      let settled = false
      const done = (err?: Error) => {
        if (settled) return
        settled = true
        if (err) reject(err)
        else resolve()
      }
      const onErr = (err: Error) => {
        destroyReadableStream(stream)
        compressor.destroy()
        if (!route.res.writableEnded) route.res.destroy(err)
        done(err)
      }
      stream.on('error', onErr)
      compressor.on('error', onErr)
      route.res.on('close', () => {
        if (!route.res.writableFinished) {
          destroyReadableStream(stream)
          compressor.destroy()
        }
        done()
      })
      route.res.on('finish', () => done())
      stream.pipe(compressor).pipe(route.res)
    })
    return
  }

  const headers: Record<string, string> = {
    ...baseHeaders,
    'content-type': asset.type,
    'content-length': String(contentLength),
    'accept-ranges': 'bytes',
    etag: quotedEtag,
    ...(isPartial ? { 'content-range': `bytes ${start}-${end}/${asset.size}` } : {}),
  }
  route.res.writeHead(isPartial ? 206 : 200, headers)
  if (contentLength === 0) {
    route.res.end()
    return
  }
  if (asset.kind === 'buffer') {
    const slice = isPartial ? asset.bytes.subarray(start, end + 1) : asset.bytes
    route.res.end(slice)
    return
  }
  if (!canPipe) {
    const chunks: Buffer[] = []
    await new Promise<void>((resolve, reject) => {
      const stream = asset.createStream(isPartial ? { start, end } : undefined)
      stream.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      stream.on('error', reject)
      stream.on('end', () => resolve())
    })
    route.res.end(Buffer.concat(chunks))
    return
  }
  await new Promise<void>((resolve, reject) => {
    const stream = asset.createStream(isPartial ? { start, end } : undefined)
    let settled = false
    const done = (err?: Error) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve()
    }
    stream.on('error', (err) => {
      destroyReadableStream(stream)
      if (!route.res.writableEnded) route.res.destroy(err)
      done(err)
    })
    route.res.on('close', () => {
      if (!route.res.writableFinished) destroyReadableStream(stream)
      done()
    })
    route.res.on('finish', () => done())
    stream.pipe(route.res)
  })
}

async function linkUploadedAssetAsync(
  db: { tags: { linkContentRefAsync: (collection: string, recordId: string, name: string, source?: string) => Promise<void> } },
  path: string,
  name: string,
) {
  const parts = splitPath(path)
  if (parts.length < 2 || !name) return
  await db.tags.linkContentRefAsync(`/${parts[0]}`, parts.slice(1).join('/'), name, 'asset')
}

export function registerDatabaseShareAndAssetRoutes(routeCtx: DatabaseHttpRouteContext) {
  const { ctx, db, savedViews, shares, assets, activeDataLocation } = routeCtx

  const resolveShareCollabStore = () => getAccountService(ctx)?.store
  const isLocalDeviceShare = (workspaceId?: string) => {
    if (getRuntimePolicy().hostMode === 'cloud') return false
    const account = getAccountService(ctx)
    if (workspaceId && account?.workspaceLocation) {
      return account.workspaceLocation(workspaceId) === 'device'
    }
    return activeDataLocation() === 'device'
  }
  const shareSnapshotOpts = (query: URLSearchParams, share?: { workspaceId?: string }) => {
    const collabStore = resolveShareCollabStore()
    const workspaceId = share?.workspaceId || currentRequestWorkspaceId() || collabStore?.activeWorkspaceId?.() || ''
    const includeAllViewRecords = isLocalDeviceShare(workspaceId)
    if (query.get('contents') === 'all') {
      return { contentIds: 'all' as const, shares, collabStore, workspaceId, includeAllViewRecords }
    }
    const record = query.get('record') || ''
    return { contentIds: record ? [record] : [], shares, collabStore, workspaceId, includeAllViewRecords }
  }
  const sharePasswordOf = (
    route: { req: { headers: IncomingMessage['headers'] }; query: URLSearchParams },
    body?: { password?: unknown },
  ) => {
    const header = String(route.req.headers['x-share-password'] ?? '')
    if (header) return header
    const query = route.query.get('password')
    if (query) return query
    return String(body?.password ?? '')
  }
  const rememberShareLan = (route: { req: { headers: IncomingMessage['headers'] } }) => {
    if (getRuntimePolicy().hostMode === 'cloud') return
    const code = String(route.req.headers['x-lan-member'] ?? '').trim()
    if (!code) return
    try {
      const account = getAccountService(ctx)
      const workspaceId = account?.store?.activeWorkspaceId?.() ?? ''
      account?.store?.rememberLanMember?.(workspaceId, code)
    } catch {
      /* 没有账号库时分享页仍可打开 */
    }
  }

  ctx.http.route('GET', '/api/db/shares', async (route) => {
    const collection = route.query.get('collection') || ''
    const reqWorkspaceId = currentRequestWorkspaceId().trim()
    if (!collection) {
      const items = []
      const listedRecords = new Set<string>()
      const allShares = await shares.listAsync(reqWorkspaceId || undefined)
      const auth = getAccountService(ctx)?.store?.authorization
      const actor =
        typeof auth?.currentActorAsync === 'function' ? await auth.currentActorAsync() : auth?.currentActor?.()
      const preloadedCols: string[] = []
      const preloadCol = async (col: string) => {
        if (auth && actor && col && !preloadedCols.includes(col)) {
          preloadedCols.push(col)
          if (typeof auth.preloadCollectionAsync === 'function') {
            await auth.preloadCollectionAsync(actor.workspaceId, col, actor.accountId)
          } else {
            auth.preloadCollection(actor.workspaceId, col, actor.accountId)
          }
        }
      }
      try {
        for (const share of allShares) {
          if (reqWorkspaceId && share.workspaceId && share.workspaceId !== reqWorkspaceId) continue
          await preloadCol(share.collection)
          try {
            await db.requirePath(
              share.kind === 'record' ? `${share.collection}/${share.recordId}` : share.collection,
              'resource:share',
            )
          } catch {
            continue
          }
          let title = share.collection.replace(/^\//, '')
          if (share.kind === 'record' && share.recordId) {
            try {
              const got = (await db.read(`${share.collection}/${share.recordId}`)) as { value?: { title?: unknown; name?: unknown } }
              title = String(got.value?.title ?? got.value?.name ?? share.recordId)
            } catch {
              // GET 请求不得产生破坏性写副作用：遇到失效/不可读记录仅跳过，不撤销持久化 share
              continue
            }
          } else {
            continue
          }
          items.push({ ...share, title, url: publicShareUrl(route.req, share.token) })
          if (share.kind === 'record' && share.recordId) {
            listedRecords.add(`${share.collection}\t${share.recordId}`)
          }
        }
        const accountId = currentAccountId()
        const workspaceId = currentRequestWorkspaceId()
        const account = (ctx as Context & {
          account?: {
            store?: {
              externallySharedRecords?: (
                accountId: string,
                workspaceId: string,
              ) => Array<{ collection: string; record_id: string }>
              externallySharedRecordsAsync?: (
                accountId: string,
                workspaceId: string,
              ) => Promise<Array<{ collection: string; record_id: string }>>
            }
          }
        }).account
        if (
          activeDataLocation() === 'cloud' &&
          accountId &&
          workspaceId &&
          (account?.store?.externallySharedRecordsAsync || account?.store?.externallySharedRecords)
        ) {
          const extRecords = account.store.externallySharedRecordsAsync
            ? await account.store.externallySharedRecordsAsync(accountId, workspaceId)
            : account.store.externallySharedRecords!(accountId, workspaceId)
          for (const record of extRecords) {
            const key = `${record.collection}\t${record.record_id}`
            if (listedRecords.has(key)) continue
            await preloadCol(record.collection)
            try {
              const got = (await db.read(`${record.collection}/${record.record_id}`)) as {
                value?: { title?: unknown; name?: unknown }
              }
              items.push({
                token: `collab:${encodeURIComponent(record.collection)}:${encodeURIComponent(record.record_id)}`,
                kind: 'record',
                collection: record.collection,
                viewId: '',
                recordId: record.record_id,
                title: String(got.value?.title ?? got.value?.name ?? record.record_id),
                url: '',
              })
              listedRecords.add(key)
            } catch {
              /* The record was removed or this account no longer has access. */
            }
          }
        }
      } finally {
        if (auth && actor) {
          for (const col of preloadedCols) {
            auth.releaseCollection(actor.workspaceId, col, actor.accountId)
          }
        }
      }
      route.send(200, { shares: items })
      return
    }
    const rawKind = route.query.get('kind')
    const kind = rawKind === 'record' ? ('record' as const) : null
    if (!kind) {
      route.send(200, { share: null })
      return
    }
    const recordId = route.query.get('recordId') || ''
    try {
      await db.requirePath(`${collection}/${recordId}`, 'resource:read')
    } catch {
      route.send(404, { error: 'not found' })
      return
    }
    const collabStore = resolveShareCollabStore()
    const workspaceId = reqWorkspaceId || collabStore?.activeWorkspaceId?.() || ''
    const share = await shares.findRecordAsync(collection, recordId, reqWorkspaceId || undefined)
    let viewPublicStats: { matchedCount: number; publicCount: number } | undefined
    if (normalizeCollectionPath(collection) === VIEWS_COLLECTION_PATH && recordId) {
      viewPublicStats =
        (await computeViewPublicStats(
          db,
          savedViews,
          shares,
          recordId,
          currentAccountId(),
          workspaceId,
          collabStore,
          isLocalDeviceShare(workspaceId),
        )) ?? undefined
    }
    let inheritance: { mode: 'inherit' | 'custom'; hasParent: boolean; parentTitle?: string } | undefined
    let inheritedShare:
      | (ReturnType<typeof shares.findRecord> & {
          url: string
          rootUrl: string
          sourceCollection: string
          sourceRecordId: string
          sourceTitle: string
        })
      | null = null
    if (activeDataLocation() === 'cloud' && workspaceId && collabStore?.recordInheritance && recordId) {
      const info = collabStore.recordInheritance(workspaceId, collection, recordId)
      let parentTitle = ''
      if (info.parent) {
        try {
          const parentGot = (await db.read(`${info.parent.collection}/${info.parent.recordId}`)) as {
            value?: { title?: unknown; name?: unknown }
          }
          parentTitle = String(parentGot.value?.title ?? parentGot.value?.name ?? '').trim()
        } catch {
          /* 上级不可读时回退默认名称 */
        }
      }
      inheritance = {
        mode: info.mode,
        hasParent: info.hasParent,
        ...(parentTitle ? { parentTitle } : {}),
      }
      if (info.mode === 'inherit' && info.ancestors.length > 0) {
        const normalizedSelfCollection = normalizeCollectionPath(collection)
        for (let i = info.ancestors.length - 1; i >= 0; i -= 1) {
          const anc = info.ancestors[i]!
          const ancShare = await shares.findRecordAsync(anc.collection, anc.recordId, workspaceId || undefined)
          if (!ancShare) continue
          if (workspaceId && ancShare.workspaceId && ancShare.workspaceId !== workspaceId) continue
          let sourceTitle = ''
          try {
            await db.requirePath(`${anc.collection}/${anc.recordId}`, 'resource:read')
            const ancGot = (await db.read(`${anc.collection}/${anc.recordId}`)) as {
              value?: { title?: unknown; name?: unknown }
            }
            sourceTitle = String(ancGot.value?.title ?? ancGot.value?.name ?? '').trim()
          } catch {
            /* 祖先不可读时绝不泄露祖先的分享链接 */
            continue
          }
          const rootUrl = publicShareUrl(route.req, ancShare.token)
          const sameCollection = normalizeCollectionPath(anc.collection) === normalizedSelfCollection
          const url = sameCollection ? `${rootUrl}/r/${encodeURIComponent(recordId)}` : rootUrl
          inheritedShare = {
            ...ancShare,
            url,
            rootUrl,
            sourceCollection: anc.collection,
            sourceRecordId: anc.recordId,
            sourceTitle: sourceTitle || anc.recordId,
          }
          break
        }
      }
    }
    const effectiveExternalCollection =
      normalizeCollectionPath(collection) === VIEWS_COLLECTION_PATH
        ? (parseViewShareRecordId(recordId)?.targetCollection || collection)
        : collection
    const allowExternalShare =
      !workspaceId || isLocalDeviceShare(workspaceId)
        ? true
        : (getAccountService(ctx)?.store?.isExternalShareAllowed?.(workspaceId, effectiveExternalCollection) ?? true)
    route.send(200, {
      share: share ? { ...share, url: publicShareUrl(route.req, share.token) } : null,
      allowExternalShare,
      ...(inheritedShare ? { inheritedShare } : { inheritedShare: null }),
      ...(inheritance ? { inheritance } : {}),
      ...(viewPublicStats ? { viewPublicStats } : {}),
    })
  })

  ctx.http.route('POST', '/api/db/shares', async (route) => {
    try {
      const body = (await route.json()) as {
        kind?: string
        collection?: string
        recordId?: string
        password?: string | null
        enabled?: boolean
        sharePlugins?: boolean
        allowCopy?: boolean
      }
      if (body.kind !== 'record') {
        route.send(400, { error: '不支持的分享类型' })
        return
      }
      const collection = String(body.collection ?? '')
      const recordId = String(body.recordId ?? '')
      if (isPersonalOnlyCollection(collection)) {
        route.send(400, { error: '该数据类型仅自己可见，不支持分享' })
        return
      }
      if (isIndexCollection(collection)) {
        route.send(400, { error: '该衍生数据类型权限跟随源记录，不支持独立分享' })
        return
      }
      const isViewShare = normalizeCollectionPath(collection) === VIEWS_COLLECTION_PATH
      const policyCollection = isViewShare
        ? (parseViewShareRecordId(recordId)?.targetCollection || collection)
        : collection
      if (!isViewShare && !db.collectionShareAllowed(policyCollection)) {
        route.send(400, { error: '该数据类型不支持分享' })
        return
      }
      await db.requirePath(`${collection}/${recordId}`, 'resource:share')
      const notifyViewShare = () => {
        if (!isViewShare) return
        const parsed = parseViewShareRecordId(recordId)
        db.notifyViewCatalog(parsed?.targetCollection || VIEWS_COLLECTION_PATH)
      }
      const shareWsId = currentRequestWorkspaceId().trim()
      if (body.enabled === false) {
        await shares.revokeRecordAsync(collection, recordId, shareWsId || undefined)
        db.notifyShareChange()
        notifyViewShare()
        route.send(200, { share: null })
        return
      }
      if (
        shareWsId &&
        !isLocalDeviceShare(shareWsId) &&
        getAccountService(ctx)?.store?.isExternalShareAllowed?.(shareWsId, policyCollection) === false
      ) {
        route.send(403, { error: '当前空间已关闭该数据类型的外部分享，请联系管理员在设置 → 工作区 → 权限中开启' })
        return
      }
      const share = await shares.upsertAsync({
        kind: 'record',
        collection,
        recordId: body.recordId,
        password: body.password,
        sharePlugins: body.sharePlugins,
        allowCopy: body.allowCopy,
        workspaceId: shareWsId,
        createdBy: currentAccountId(),
      })
      db.notifyShareChange()
      notifyViewShare()
      route.send(200, { share: { ...share, url: publicShareUrl(route.req, share.token) } })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  const runInShareContext = <T>(share: { workspaceId?: string; createdBy?: string }, fn: () => T): T => {
    const withWs = () => (share.workspaceId ? runWithRequestWorkspace(share.workspaceId, fn) : fn())
    return share.createdBy ? runWithAccount(share.createdBy, withWs) : withWs()
  }
  const sharePwIpFailBuckets = new BoundedMap<string, number[]>(2048)
  const sharePwTokenFailBuckets = new BoundedMap<string, number[]>(2048)
  const SHARE_PW_WINDOW_MS = 60_000
  const SHARE_PW_MAX_FAILURES = 20
  const shareClientIp = (req: RouteContext['req']) => clientIp(req)
  const verifySharePassword = async (
    route: RouteContext,
    token: string,
    share: { hasPassword: boolean },
    body?: { password?: string },
  ): Promise<boolean> => {
    if (!share.hasPassword) return true
    const candidate = sharePasswordOf(route, body)
    if (!candidate) {
      route.send(401, { needsPassword: true })
      return false
    }
    const now = Date.now()
    const cutoff = now - SHARE_PW_WINDOW_MS
    const ipBucketKey = `${token}\0${shareClientIp(route.req)}`
    const prevIp = sharePwIpFailBuckets.get(ipBucketKey)
    const activeIp = prevIp ? prevIp.filter((ts) => ts > cutoff) : []
    const prevToken = sharePwTokenFailBuckets.get(token)
    const activeToken = prevToken ? prevToken.filter((ts) => ts > cutoff) : []
    if (activeIp.length >= SHARE_PW_MAX_FAILURES || activeToken.length >= SHARE_PW_MAX_FAILURES) {
      if (activeIp.length > 0) sharePwIpFailBuckets.set(ipBucketKey, activeIp)
      if (activeToken.length > 0) sharePwTokenFailBuckets.set(token, activeToken)
      const earliestBlocked =
        activeToken.length >= SHARE_PW_MAX_FAILURES
          ? (activeToken[0] ?? now)
          : (activeIp[0] ?? now)
      const retryAfterSec = Math.max(1, Math.ceil((earliestBlocked + SHARE_PW_WINDOW_MS - now) / 1000))
      route.res.setHeader('retry-after', String(retryAfterSec))
      route.send(429, { error: '密码尝试过于频繁，请稍后再试', retryAfterSec })
      return false
    }
    const ok = await shares.verifyPasswordAsync(token, candidate)
    if (ok) {
      if (prevIp) sharePwIpFailBuckets.delete(ipBucketKey)
      return true
    }
    activeIp.push(now)
    activeToken.push(now)
    sharePwIpFailBuckets.set(ipBucketKey, activeIp)
    sharePwTokenFailBuckets.set(token, activeToken)
    route.send(401, { needsPassword: true })
    return false
  }

  const serveShareSnapshot = async (route: RouteContext, body?: { password?: string }) => {
    const token = route.params.token ?? ''
    const share = await shares.getAsync(token)
    if (!share) {
      route.send(404, { error: 'not found' })
      return
    }
    if (!(await verifySharePassword(route, token, share, body))) return
    rememberShareLan(route)
    try {
      const snapshot = await runInShareContext(share, () =>
        buildShareSnapshot(db, savedViews, share, shareSnapshotOpts(route.query, share)),
      )
      route.send(200, snapshot)
    } catch (error) {
      const msg = String(error)
      if (share.kind === 'record' && /unknown record/.test(msg)) {
        await shares.revokeAsync(token)
        route.send(404, { error: 'not found' })
        return
      }
      route.send(400, { error: msg })
    }
  }

  ctx.http.route('GET', '/api/share/:token', (route) => serveShareSnapshot(route))
  ctx.http.route('POST', '/api/share/:token', async (route) => {
    const body = (await route.json()) as { password?: string }
    await serveShareSnapshot(route, body)
  })

  ctx.http.route('GET', '/api/share/:token/content/:recordId', async (route) => {
    const token = route.params.token ?? ''
    const share = await shares.getAsync(token)
    if (!share) {
      route.send(404, { error: 'not found' })
      return
    }
    if (!(await verifySharePassword(route, token, share))) return
    const recordId = route.params.recordId ?? ''
    try {
      const collabStore = resolveShareCollabStore()
      const workspaceId = share.workspaceId || currentRequestWorkspaceId() || collabStore?.activeWorkspaceId?.() || ''
      const includeAllViewRecords = isLocalDeviceShare(workspaceId)
      const snapshot = await runInShareContext(share, () =>
        buildShareSnapshot(db, savedViews, share, {
          contentIds: [recordId],
          shares,
          collabStore,
          workspaceId,
          includeAllViewRecords,
        }),
      )
      if (!snapshot.records.some((row) => String(row.id) === recordId)) {
        route.send(404, { error: 'not found' })
        return
      }
      route.send(200, {
        id: recordId,
        content: snapshot.contents[recordId] ?? null,
        pluginIds: snapshot.pluginIds,
        assets: snapshot.assets,
      })
    } catch {
      route.send(404, { error: 'not found' })
    }
  })

  const MAX_SHARE_MANIFEST_CACHE = 128
  const SHARE_MANIFEST_TTL_MS = 15_000
  const shareAssetManifestCache = new BoundedMap<string, { assets: Set<string>; gen: number; expiresAt: number }>(
    MAX_SHARE_MANIFEST_CACHE,
  )

  ctx.http.route('GET', '/api/share/:token/file/:name', async (route) => {
    const token = route.params.token ?? ''
    const share = await shares.getAsync(token)
    if (!share) {
      route.send(404, { error: 'not found' })
      return
    }
    if (!(await verifySharePassword(route, token, share))) return
    try {
      const record = route.query.get('record') || ''
      const collabStore = resolveShareCollabStore()
      const workspaceId = share.workspaceId || currentRequestWorkspaceId() || collabStore?.activeWorkspaceId?.() || ''
      const includeAllViewRecords = isLocalDeviceShare(workspaceId)
      const cacheKey = `${token}\0${record}\0${workspaceId}\0${share.updatedAt ?? 0}`
      const gen = db.cacheGeneration()
      const now = Date.now()
      let cached = shareAssetManifestCache.get(cacheKey)
      if (!cached || cached.gen !== gen || cached.expiresAt <= now) {
        const snapshot = await runInShareContext(share, () =>
          buildShareSnapshot(
            db,
            savedViews,
            share,
            record
              ? { contentIds: [record], shares, collabStore, workspaceId, includeAllViewRecords }
              : { contentIds: [], shares, collabStore, workspaceId, includeAllViewRecords },
          ),
        )
        cached = {
          assets: new Set(snapshot.assets),
          gen,
          expiresAt: now + SHARE_MANIFEST_TTL_MS,
        }
        shareAssetManifestCache.set(cacheKey, cached)
      }
      const name = route.params.name ?? ''
      if (!cached.assets.has(name)) {
        route.send(404, { error: 'not found' })
        return
      }
      const opened = await assets.openAny(name, {
        matchesEtag: (etag) => matchesHttpEtag(route.req.headers['if-none-match'], etag),
      })
      await sendOpenedAsset(route, opened, {
        'cache-control': isHashedAssetName(name) ? 'public, max-age=31536000, immutable' : 'private, no-cache',
      })
    } catch {
      route.send(404, { error: 'not found' })
    }
  })

  const shareAllowsPlugin = async (share: NonNullable<ReturnType<SharesStore['get']>>, id: string, recordHint = '') => {
    if (!share.sharePlugins || !isSharePluginId(id)) return false
    const collabStore = resolveShareCollabStore()
    if (collabStore?.isPluginTakenDown?.(id)) return false
    const pluginStore = getPluginStorePort(ctx)
    if (pluginStore?.isTakenDown?.(id)) return false
    const workspaceId = share.workspaceId || currentRequestWorkspaceId() || collabStore?.activeWorkspaceId?.() || ''
    const includeAllViewRecords = isLocalDeviceShare(workspaceId)
    const snapshot = await runInShareContext(share, () =>
      buildShareSnapshot(db, savedViews, share, {
        contentIds: recordHint ? [recordHint] : 'all',
        shares,
        collabStore,
        workspaceId,
        includeAllViewRecords,
      }),
    )
    if (snapshot.pluginIds.includes(id)) return true
    if (recordHint) {
      const fullSnapshot = await runInShareContext(share, () =>
        buildShareSnapshot(db, savedViews, share, {
          contentIds: 'all',
          shares,
          collabStore,
          workspaceId,
          includeAllViewRecords,
        }),
      )
      return fullSnapshot.pluginIds.includes(id)
    }
    return false
  }

  const sharePluginPackOpts = () => ({
    pluginDir: hostPluginDir(),
    sandboxDir: hostPluginDevDir(),
    versionsDir: hostPluginVersionsDir(),
    includeHost: getRuntimePolicy().allowHostPluginCode,
  })

  ctx.http.route('GET', '/api/share/:token/plugin/:id/web.js', async (route) => {
    const token = route.params.token ?? ''
    const share = await shares.getAsync(token)
    if (!share) {
      route.send(404, { error: 'not found' })
      return
    }
    if (!(await verifySharePassword(route, token, share))) return
    const id = String(route.params.id ?? '')
    try {
      if (!(await shareAllowsPlugin(share, id, route.query.get('record') || ''))) {
        route.send(404, { error: 'not found' })
        return
      }
      const body = await readSharePluginWebJsAsync(process.cwd(), id, sharePluginPackOpts())
      if (!body) {
        route.send(404, { error: 'not found' })
        return
      }
      const rawBuf = Buffer.from(body, 'utf8')
      const etag = `"${createHash('sha256').update(rawBuf).digest('hex').slice(0, 24)}"`
      const baseHeaders: Record<string, string> = {
        'cache-control': 'public, max-age=300',
        etag,
        'Access-Control-Allow-Origin': '*',
      }
      if (matchesHttpEtag(route.req.headers['if-none-match'], etag)) {
        route.res.writeHead(304, baseHeaders)
        route.res.end()
        return
      }
      const contentType = 'text/javascript; charset=utf-8'
      const { body: outBuf, encoding } = await encodeAssetPayloadAsync(
        rawBuf,
        contentType,
        route.req.headers['accept-encoding'],
        { cacheKey: `share-plugin:${id}:${etag}` },
      )
      route.res.writeHead(200, {
        ...baseHeaders,
        'content-type': contentType,
        'content-length': String(outBuf.length),
        ...(encoding ? { 'content-encoding': encoding, vary: 'Accept-Encoding' } : {}),
      })
      route.res.end(outBuf)
    } catch {
      route.send(404, { error: 'not found' })
    }
  })

  ctx.http.route('GET', '/api/share/:token/plugin/:id', async (route) => {
    const token = route.params.token ?? ''
    const share = await shares.getAsync(token)
    if (!share) {
      route.send(404, { error: 'not found' })
      return
    }
    if (!(await verifySharePassword(route, token, share))) return
    if (!share.sharePlugins) {
      route.send(403, { error: 'plugins are not shared' })
      return
    }
    const id = String(route.params.id ?? '').replace(/\.zip$/i, '')
    try {
      if (!(await shareAllowsPlugin(share, id, route.query.get('record') || ''))) {
        route.send(404, { error: 'not found' })
        return
      }
      const zip = await zipSharePluginSourceAsync(process.cwd(), id, sharePluginPackOpts())
      if (!zip) {
        route.send(404, { error: 'not found' })
        return
      }
      route.res.writeHead(200, {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${id}.zip"`,
        'cache-control': 'no-store',
      })
      route.res.end(Buffer.from(zip))
    } catch {
      route.send(404, { error: 'not found' })
    }
  })

  const serveDbFile: Parameters<typeof ctx.http.route>[2] = async (route) => {
    try {
      const name = route.params.name ?? ''
      const path = route.query.get('path') || String(route.req.headers['x-biu-resource-path'] ?? '')
      if (path) await db.requireAssetForPath(name, path, 'resource:read')
      else await db.requireAssetAsync(name, 'resource:read')
      const opened = await assets.openAny(name, {
        matchesEtag: (etag) => matchesHttpEtag(route.req.headers['if-none-match'], etag),
      })
      const suggested = route.query.get('download')
      const inline = !suggested && (opened.type.startsWith('image/') || opened.type.startsWith('audio/') || opened.type.startsWith('video/'))
      await sendOpenedAsset(route, opened, {
        'content-disposition': assetContentDisposition(name, suggested, inline),
        'cache-control': isHashedAssetName(name) ? 'public, max-age=31536000, immutable' : 'private, no-cache',
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      })
    } catch {
      route.send(404, { error: 'not found' })
    }
  }

  const putDbFile = async (route: Parameters<Parameters<typeof ctx.http.route>[2]>[0], legacyAssetOnly = false) => {
    try {
      const name = route.params.name ?? ''
      const path = route.query.get('path') || String(route.req.headers['x-biu-resource-path'] ?? '')
      if (path) await db.requireAssetForPath(name, path, 'resource:update')
      else if (legacyAssetOnly) await db.requireAssetAsync(name, 'resource:update')
      else {
        route.send(400, { error: 'resource path required' })
        return
      }
      const bytes = await route.bytes()
      const written = isHashedAssetName(name)
        ? await assets.write(name, bytes)
        : await assets.writeDoc(name, bytes, { etag: parseIfMatch(route.req.headers['if-match']) })
      await db.tags.putAttachmentAsync({
        name: written.name,
        etag: written.etag,
        mime: mimeOfAsset(written.name),
        bytes: written.bytes,
        kind: 'asset',
        storage: written.storage,
      })
      db.rememberAssetUploader?.(written.name)
      if (path) await linkUploadedAssetAsync(db, path, written.name)
      const assetWs = resolveScopedWorkspaceId(ctx)
      const assetAccount = currentAccountId()
      const assetPrivacy = await db.resolveAssetBroadcastPrivacyAsync?.(written.name, path)
      const targetAccount = assetPrivacy?.accountId || assetAccount
      ctx.http.broadcast?.(
        DATABASE_CHANNEL,
        databaseChannelPayload('asset', {
          asset: { name: written.name, etag: written.etag },
          ...(assetPrivacy?.privateOnly ? { private: true } : {}),
        }),
        assetWs || undefined,
        targetAccount || undefined,
      )
      route.send(200, { ok: true, ...written })
    } catch (error) {
      if (error instanceof AssetConflictError) {
        route.send(409, { error: 'etag conflict', etag: error.etag })
        return
      }
      route.send(400, { error: String(error) })
    }
  }

  const putHashFile: Parameters<typeof ctx.http.route>[2] = async (route) => {
    try {
      const name = route.params.name ?? ''
      const path = route.query.get('path') || String(route.req.headers['x-biu-resource-path'] ?? '')
      if (!path) {
        route.send(400, { error: 'resource path required' })
        return
      }
      await db.requireAssetForPath(name, path, 'resource:update')
      const bytes = await route.bytes()
      const written = await assets.write(name, bytes)
      await db.tags.putAttachmentAsync({
        name: written.name,
        etag: written.etag,
        mime: mimeOfAsset(written.name),
        bytes: written.bytes,
        kind: 'asset',
        storage: written.storage,
      })
      db.rememberAssetUploader?.(written.name)
      await linkUploadedAssetAsync(db, path, written.name)
      const assetWs = resolveScopedWorkspaceId(ctx)
      const assetAccount = currentAccountId()
      const assetPrivacy = await db.resolveAssetBroadcastPrivacyAsync?.(written.name, path)
      const targetAccount = assetPrivacy?.accountId || assetAccount
      ctx.http.broadcast?.(
        DATABASE_CHANNEL,
        databaseChannelPayload('asset', {
          asset: { name: written.name, etag: written.etag },
          ...(assetPrivacy?.privateOnly ? { private: true } : {}),
        }),
        assetWs || undefined,
        targetAccount || undefined,
      )
      route.send(200, { ok: true, ...written })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  }

  ctx.http.route('PUT', '/api/db/file/hash/:name', putHashFile)
  ctx.http.route('GET', '/api/db/file/:name', serveDbFile)
  ctx.http.route('PUT', '/api/db/file/:name', putDbFile)
  // Compatibility aliases share authorization, ETag handling and attachment tracking.
  ctx.http.route('GET', '/api/page/file/:name', serveDbFile)
  ctx.http.route('PUT', '/api/page/file/:name', (route) => putDbFile(route, true))
  ctx.http.route('GET', '/api/doc/file/:name', serveDbFile)
  ctx.http.route('PUT', '/api/doc/file/:name', putDbFile)
}
