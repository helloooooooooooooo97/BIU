import {
  EditorContentConflictError,
  readEditorYjsSnapshot,
  readEditorYjsSnapshotAsync,
} from '@biu/host-storage/editor-content'
import { blockRowsToDoc, formatBlockTreeOutline } from '@biu/type-file-system/editor-doc'
import { uint8ToBase64 } from '@biu/type-file-system/yjs-wire'
import { currentAccountId, currentPromptLocale, currentRequestWorkspaceId, runWithPromptLocale } from '@biu/host-runtime/data-paths'
import { getAccountService } from '@biu/host-account'
import { parseContractBody, sendValidationError } from '@biu/host-http/contract-route'
import { parseOptionalRequestLocale } from '@biu/host-http/locale'
import { FSDB_CONTRACTS } from '@biu/types/api-contracts'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { getToolsPort } from '@biu/host-runtime/ports'
import { asPublicProfileAsync, writeWorkspaceProfileAsync } from './workspace-profile.ts'
import {
  PAGES_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../paths.ts'
import { searchPublicBannerPhotos } from './banner-search.ts'
import { asDeleteQuery, parseListColumnsParam, parseSortsParam } from './schema-coerce.ts'
import { DATABASE_TOOL_NAMES } from './agent-tools.ts'
import { isEditorContentSpec, splitPath } from './db-query-helpers.ts'
import {
  databaseHttpFailure,
  extractOriginClientId,
  runWithOriginClientId,
  sendDatabaseRoute,
  type DatabaseHttpRouteContext,
} from './http-routes-shared.ts'

export function registerDatabaseRecordRoutes(routeCtx: DatabaseHttpRouteContext) {
  const { ctx, db, savedViews, tags, activeDataLocation, ensureSeedsForPath, requireSavedViewsPath } = routeCtx

  ctx.http.route('GET', '/api/profile', async (route) => {
    let dataLocation: 'device' | 'cloud' = getRuntimePolicy().hostMode === 'cloud' ? 'cloud' : 'device'
    let accountPrefs: Record<string, unknown> | null = null
    try {
      const account = getAccountService(ctx)
      const policy = getRuntimePolicy()
      const workspaceId =
        currentRequestWorkspaceId() ||
        (policy.allowImplicitActiveWorkspace
          ? account?.store?.activeWorkspaceIdAsync
            ? await account.store.activeWorkspaceIdAsync()
            : account?.store?.activeWorkspaceId()
          : '') ||
        ''
      if (workspaceId && account?.workspaceLocation) dataLocation = account.workspaceLocation(workspaceId)
      const actorId = currentAccountId()
      if (actorId && workspaceId && (account?.store?.workspacePrefsAsync || account?.store?.workspacePrefs)) {
        const prefs = account.store.workspacePrefsAsync
          ? await account.store.workspacePrefsAsync(actorId, workspaceId)
          : account.store.workspacePrefs(actorId, workspaceId)
        accountPrefs = {
          starredViews: prefs.starredViews,
          starredRecords: prefs.starredRecords,
          pinnedAgents: prefs.pinnedAgents,
          ...(prefs.viewOrder ? { viewOrder: prefs.viewOrder } : {}),
          ...(prefs.theme ? { theme: prefs.theme } : {}),
          ...(prefs.accent ? { accent: prefs.accent } : {}),
          ...(prefs.pagePrefs ? { pagePrefs: prefs.pagePrefs } : {}),
        }
      }
    } catch {
      /* 没有账号服务时沿用宿主位置 */
    }
    const base = await asPublicProfileAsync()
    route.send(200, {
      ...base,
      ...(accountPrefs ?? {}),
      ...(accountPrefs?.pagePrefs
        ? { pagePrefs: { ...(base.pagePrefs ?? {}), ...(accountPrefs.pagePrefs as Record<string, unknown>) } }
        : {}),
      localData: dataLocation === 'device',
      dataLocation,
    })
  })

  ctx.http.route('POST', '/api/profile', async (route) => {
    try {
      const body = (await route.json()) as {
        name?: unknown
        avatar?: unknown
        theme?: unknown
        accent?: unknown
        pagePrefs?: unknown
        starredViews?: unknown
        starredRecords?: unknown
        pinnedAgents?: unknown
        viewOrder?: unknown
      }
      const policy = getRuntimePolicy()
      const actorId = currentAccountId()
      let resolvedWorkspaceId = currentRequestWorkspaceId()
      let savedAccountPrefs: Record<string, unknown> | null = null
      if (actorId) {
        const account = getAccountService(ctx)
        const workspaceId =
          resolvedWorkspaceId ||
          (policy.allowImplicitActiveWorkspace
            ? account?.store?.activeWorkspaceIdAsync
              ? await account.store.activeWorkspaceIdAsync()
              : account?.store?.activeWorkspaceId()
            : '') ||
          ''
        resolvedWorkspaceId = workspaceId
        if (workspaceId && (account?.store?.saveWorkspacePrefsAsync || account?.store?.saveWorkspacePrefs)) {
          const prefsPatch = {
            ...(body.theme === 'dark' || body.theme === 'light' ? { theme: body.theme } : {}),
            ...(typeof body.accent === 'string' ? { accent: body.accent } : {}),
            ...(body.pagePrefs !== undefined ? { pagePrefs: body.pagePrefs } : {}),
            ...(body.starredViews !== undefined ? { starredViews: body.starredViews } : {}),
            ...(body.starredRecords !== undefined ? { starredRecords: body.starredRecords } : {}),
            ...(body.pinnedAgents !== undefined ? { pinnedAgents: body.pinnedAgents } : {}),
            ...(body.viewOrder !== undefined ? { viewOrder: body.viewOrder } : {}),
          }
          const saved = account.store.saveWorkspacePrefsAsync
            ? await account.store.saveWorkspacePrefsAsync(actorId, prefsPatch, workspaceId)
            : account.store.saveWorkspacePrefs(actorId, prefsPatch, workspaceId)
          savedAccountPrefs = {
            starredViews: saved.starredViews,
            starredRecords: saved.starredRecords,
            pinnedAgents: saved.pinnedAgents,
            ...(saved.viewOrder ? { viewOrder: saved.viewOrder } : {}),
            ...(saved.theme ? { theme: saved.theme } : {}),
            ...(saved.accent ? { accent: saved.accent } : {}),
            ...(saved.pagePrefs ? { pagePrefs: saved.pagePrefs } : {}),
          }
        }
      }
      if (policy.hostMode === 'cloud' && (!actorId || !resolvedWorkspaceId)) {
        route.send(403, { error: '云端模式缺少账号或工作区上下文，拒绝写入个人配置' })
        return
      }
      const base =
        policy.hostMode !== 'cloud'
          ? await asPublicProfileAsync(
              await writeWorkspaceProfileAsync({
                name: typeof body.name === 'string' ? body.name : undefined,
                avatar: typeof body.avatar === 'string' ? body.avatar : undefined,
                theme: body.theme === 'dark' || body.theme === 'light' ? body.theme : undefined,
                accent: typeof body.accent === 'string' ? (body.accent as never) : undefined,
                pagePrefs: body.pagePrefs,
              }),
            )
          : await asPublicProfileAsync()
      route.send(200, {
        ...base,
        ...(savedAccountPrefs ?? {}),
        ...(savedAccountPrefs?.pagePrefs
          ? { pagePrefs: { ...(base.pagePrefs ?? {}), ...(savedAccountPrefs.pagePrefs as Record<string, unknown>) } }
          : {}),
      })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('GET', '/api/db/list', async (route) => {
    await sendDatabaseRoute(route, async () => {
      const path = route.query.get('path') || '/'
      const rawViewId = (route.query.get('view_id') ?? route.query.get('viewId') ?? '').trim()
      if (rawViewId) await savedViews.ensureWorkspaceHydratedAsync()
      const viewResolved = rawViewId ? db.resolveViewFilter(path, rawViewId) : null
      let explicitFilter: Record<string, unknown> | undefined
      const raw = route.query.get('filter')
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) explicitFilter = parsed as Record<string, unknown>
        } catch {
          explicitFilter = undefined
        }
      }
      const rawTreeRoot = (route.query.get('treeRoot') ?? '').trim()
      const mergedFilter =
        viewResolved || explicitFilter || rawTreeRoot
          ? {
              ...(viewResolved?.filter ?? {}),
              ...(explicitFilter ?? {}),
              ...(rawTreeRoot ? { $treeRoot: rawTreeRoot } : {}),
            }
          : undefined
      const rawQ = route.query.get('q')
      const rawSort = route.query.get('sort')
      const rawDir = route.query.get('dir')
      const omitSchema = route.query.get('includeSchema') === '0' || route.query.get('includeSchema') === 'false'
      return db
        .list(path, mergedFilter && Object.keys(mergedFilter).length ? mergedFilter : undefined, {
          q: rawQ !== null ? rawQ : (viewResolved?.q ?? ''),
          sortField: rawSort || viewResolved?.sortField || '',
          sortDir: rawDir ? (rawDir === 'desc' ? 'desc' : 'asc') : (viewResolved?.sortDir ?? 'asc'),
          sorts: parseSortsParam(route.query.get('sorts')),
          limit: route.query.get('limit') ? Number(route.query.get('limit')) : undefined,
          offset: route.query.get('offset') ? Number(route.query.get('offset')) : undefined,
          columns: parseListColumnsParam(route.query.get('columns')),
        })
        .then((res) => {
          if (omitSchema && res && typeof res === 'object' && 'schema' in res) {
            const copy = { ...(res as Record<string, unknown>) }
            delete copy.schema
            return copy
          }
          return res
        })
    })
  })

  const runGroupedList = async (
    path: string,
    opts: {
      q?: string
      sort?: string
      dir?: string
      sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
      columns?: string[]
      includeSchema?: boolean
      groups?: Array<{ key: string; filter?: Record<string, unknown>; limit?: number; offset?: number }>
    },
  ) => {
    const groups = Array.isArray(opts.groups) ? opts.groups.slice(0, 120) : []
    const q = typeof opts.q === 'string' ? opts.q : ''
    const sortField = typeof opts.sort === 'string' ? opts.sort : ''
    const sortDir: 'asc' | 'desc' = opts.dir === 'desc' ? 'desc' : 'asc'
    const sorts = Array.isArray(opts.sorts) ? opts.sorts : undefined
    const columns = Array.isArray(opts.columns) ? opts.columns.filter((c): c is string => typeof c === 'string') : undefined
    const includeSchema = opts.includeSchema !== false

    let sharedSchema: unknown
    const buckets: Array<{ key: string; items: unknown[]; total: number }> = []
    for (const group of groups) {
      const res = (await db.list(path, group.filter && Object.keys(group.filter).length ? group.filter : undefined, {
        q,
        sortField,
        sortDir,
        sorts,
        limit: typeof group.limit === 'number' ? group.limit : undefined,
        offset: typeof group.offset === 'number' ? group.offset : undefined,
        columns,
      })) as { items?: unknown[]; total?: number; schema?: unknown }
      if (includeSchema && sharedSchema === undefined && res.schema !== undefined) {
        sharedSchema = res.schema
      }
      buckets.push({
        key: String(group.key ?? ''),
        items: Array.isArray(res.items) ? res.items : [],
        total: typeof res.total === 'number' ? res.total : Array.isArray(res.items) ? res.items.length : 0,
      })
    }
    return {
      kind: 'grouped' as const,
      path,
      ...(includeSchema && sharedSchema !== undefined ? { schema: sharedSchema } : {}),
      buckets,
    }
  }

  ctx.http.route('POST', '/api/db/grouped-list', async (route) => {
    try {
      const parsed = parseContractBody(FSDB_CONTRACTS.groupedList, await route.json())
      if (!parsed.ok) {
        sendValidationError(route, parsed.issues)
        return
      }
      const body = parsed.data
      route.send(200, await runGroupedList(String(body.path ?? '/'), body))
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('POST', '/api/db/view-bootstrap', async (route) => {
    await sendDatabaseRoute(route, async () => {
      const body = (await route.json()) as {
        path?: string
        includeSavedViews?: boolean
        includeTags?: boolean
        list?: {
          q?: string
          sort?: string
          dir?: string
          sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
          filter?: Record<string, unknown>
          treeRoot?: string
          limit?: number
          offset?: number
          columns?: string[]
          includeSchema?: boolean
        }
        grouped?: {
          q?: string
          sort?: string
          dir?: string
          sorts?: Array<{ field: string; dir: 'asc' | 'desc' }>
          columns?: string[]
          includeSchema?: boolean
          groups?: Array<{
            key: string
            filter?: Record<string, unknown>
            limit?: number
            offset?: number
          }>
        }
      }
      const rawPath = String(body?.path ?? '/')
      const normalizedPath = normalizeCollectionPath(rawPath)
      const stat = await db.stat(rawPath)
      const out: Record<string, unknown> = { path: rawPath, stat }
      const statHasSchema = Boolean(
        stat && typeof stat === 'object' && 'schema' in stat && (stat as { schema?: unknown }).schema,
      )

      if (body?.includeSavedViews && normalizedPath && normalizedPath !== '/' && normalizedPath !== VIEWS_COLLECTION_PATH) {
        try {
          await requireSavedViewsPath(normalizedPath)
          const accountId = currentAccountId()
          out.savedViews = await savedViews.runWithWarmedPolicyAsync(accountId, async () => {
            ensureSeedsForPath(normalizedPath)
            await savedViews.flushAsync()
            return savedViews.clientViewsFor(normalizedPath, accountId)
          })
        } catch {
          /* omit savedViews if path is not view-accessible */
        }
      }

      if (body?.includeTags) {
        try {
          await db.requirePath(TAGS_COLLECTION_PATH, 'resource:read')
          const allTags = await tags.listAsync('')
          const allowedIds = await db.visibleTagIdsAsync(
            allTags.map((item) => item.id),
            'resource:read',
          )
          out.tags = allTags.filter((item) => allowedIds.has(item.id))
        } catch {
          /* omit tags if caller lacks tag read permission */
        }
      }

      if (body?.list) {
        const l = body.list
        const mergedFilter =
          (l.filter && Object.keys(l.filter).length) || l.treeRoot
            ? {
                ...(l.filter ?? {}),
                ...(l.treeRoot ? { $treeRoot: l.treeRoot } : {}),
              }
            : undefined
        const listRes = await db.list(rawPath, mergedFilter, {
          q: typeof l.q === 'string' ? l.q : '',
          sortField: typeof l.sort === 'string' ? l.sort : '',
          sortDir: l.dir === 'desc' ? 'desc' : 'asc',
          sorts: Array.isArray(l.sorts) ? l.sorts : undefined,
          limit: typeof l.limit === 'number' ? l.limit : undefined,
          offset: typeof l.offset === 'number' ? l.offset : undefined,
          columns: Array.isArray(l.columns) ? l.columns.filter((c): c is string => typeof c === 'string') : undefined,
        })
        if ((l.includeSchema === false || statHasSchema) && listRes && typeof listRes === 'object' && 'schema' in listRes) {
          const copy = { ...(listRes as Record<string, unknown>) }
          delete copy.schema
          out.list = copy
        } else {
          out.list = listRes
        }
      }

      if (body?.grouped && Array.isArray(body.grouped.groups)) {
        out.grouped = await runGroupedList(
          rawPath,
          statHasSchema ? { ...body.grouped, includeSchema: false } : body.grouped,
        )
      }

      return out
    })
  })

  ctx.http.route('GET', '/api/db/groups', async (route) => {
    await sendDatabaseRoute(route, () => {
      const raw = route.query.get('filter')
      const filter = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined
      return db.attributeGroups(route.query.get('path') || '/', route.query.get('field') || '', filter, route.query.get('q') || '')
    })
  })

  ctx.http.route('GET', '/api/db/read', async (route) => {
    await sendDatabaseRoute(route, async () => {
      const result = await db.read(route.query.get('path') || '/')
      if (!result || typeof result !== 'object' || !('kind' in result) || result.kind !== 'record') {
        return result
      }
      const rawIncludeSchema = route.query.get('includeSchema')
      const omitSchema = rawIncludeSchema === '0' || rawIncludeSchema === 'false'
      const columns = parseListColumnsParam(route.query.get('columns'))
      if (!omitSchema && !columns?.length) return result
      const out: Record<string, unknown> = { ...(result as Record<string, unknown>) }
      if (omitSchema) delete out.schema
      if (columns?.length && out.value && typeof out.value === 'object' && !Array.isArray(out.value)) {
        const src = out.value as Record<string, unknown>
        const projected: Record<string, unknown> = {}
        if ('id' in src) projected.id = src.id
        for (const col of columns) {
          if (col in src) projected[col] = src[col]
        }
        out.value = projected
      }
      return out
    })
  })

  ctx.http.route('GET', '/api/db/preview-status', async (route) => {
    await sendDatabaseRoute(route, () => db.previewStatus(route.query.get('path') || '/'))
  })

  ctx.http.route('GET', '/api/db/backlinks', async (route) => {
    await sendDatabaseRoute(route, () => db.backlinks(route.query.get('path') || '/'))
  })

  ctx.http.route('GET', '/api/db/banner-gallery', (route) =>
    sendDatabaseRoute(route, async () => {
      await db.requirePath(PAGES_COLLECTION_PATH, 'resource:read')
      return { items: await db.tags.listBannerGalleryAsync() }
    }),
  )

  ctx.http.route('GET', '/api/db/banner-search', (route) =>
    sendDatabaseRoute(route, async () => {
      await db.requirePath(PAGES_COLLECTION_PATH, 'resource:read')
      return searchPublicBannerPhotos(route.query.get('q') || '')
    }),
  )

  ctx.http.route('POST', '/api/db/banner-gallery', async (route) => {
    try {
      await db.requirePath(PAGES_COLLECTION_PATH, 'resource:update')
      const body = (await route.json()) as { id?: string }
      const id = String(body?.id ?? '').trim()
      if (!id) {
        route.send(400, { error: 'id required' })
        return
      }
      route.send(200, { ok: await db.tags.forgetBannerGalleryAsync(id) })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('GET', '/api/db/stat', async (route) => {
    await sendDatabaseRoute(route, () => db.stat(route.query.get('path') || '/'))
  })

  ctx.http.route('GET', '/api/db/content', async (route) => {
    try {
      const targetPath = route.query.get('path') || '/'
      const result = await db.content(targetPath)
      const version = typeof result.version === 'number' && result.version > 0 ? result.version : 0
      if (version > 0) {
        const etag = `W/"v${version}"`
        route.res.setHeader?.('etag', etag)
        route.res.setHeader?.('cache-control', 'private, no-cache')
      }
      const includeYjs = route.query.get('includeYjs') === '1' || route.query.get('includeYjs') === 'true'
      let yjsFields: { yjsSnapshot: string; yjsHeadSeq: number } | null = null
      if (includeYjs) {
        const parts = splitPath(result.path)
        if (parts.length === 2) {
          const collection = `/${parts[0]}`
          const recordId = parts[1]!
          const spec = db.collection(collection)
          if (spec && isEditorContentSpec(spec)) {
            const driver = tags.driverFor()
            const snap = driver
              ? await readEditorYjsSnapshotAsync(driver, collection, recordId, { autoGenesis: true })
              : readEditorYjsSnapshot(tags.ensure(), collection, recordId, { autoGenesis: true })
            if (snap) {
              yjsFields = {
                yjsSnapshot: uint8ToBase64(snap.state),
                yjsHeadSeq: snap.headSeq,
              }
            }
          }
        }
      }
      const omitBody = (route.query.get('includeBody') === '0' || route.query.get('includeBody') === 'false') && Boolean(result.doc)
      if (omitBody) {
        const { value: _ignored, ...rest } = result
        route.send(200, yjsFields ? { ...rest, ...yjsFields } : rest)
        return
      }
      route.send(200, yjsFields ? { ...result, ...yjsFields } : result)
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })

  ctx.http.route('POST', '/api/db/content', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const parsed = parseContractBody(FSDB_CONTRACTS.writeContent, await route.json())
        if (!parsed.ok) {
          sendValidationError(route, parsed.issues)
          return
        }
        const body = parsed.data
        const path = String(body.path ?? '')
        const version = typeof body.version === 'number' && Number.isInteger(body.version) ? body.version : undefined
        route.send(
          200,
          await db.writeContent(path, body.value, version, {
            doc: body.doc,
            baseDoc: body.baseDoc,
            patch: body.patch,
            force: body.force === true,
            compact: body.compact === true,
          }),
        )
      } catch (error) {
        if (error instanceof EditorContentConflictError) {
          route.send(409, {
            error: error.message,
            code: error.code,
            expectedVersion: error.expectedVersion,
            actualVersion: error.actualVersion,
            ...(error.detail?.serverBody !== undefined ? { serverValue: error.detail.serverBody } : {}),
            ...(error.detail?.serverDoc !== undefined ? { serverDoc: error.detail.serverDoc } : {}),
            ...(error.detail?.conflicts ? { conflicts: error.detail.conflicts } : {}),
            ...(error.detail?.mergedPreview ? { mergedPreview: error.detail.mergedPreview } : {}),
          })
          return
        }
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  ctx.http.route('GET', '/api/db/content/blocks', async (route) => {
    await sendDatabaseRoute(route, async () => {
      const path = route.query.get('path') || '/'
      const blocks = await db.listContentBlocks(path)
      const tree = formatBlockTreeOutline(blockRowsToDoc(blocks))
      return { kind: 'blocks' as const, path, tree, blocks }
    })
  })

  ctx.http.route('POST', '/api/db/content/blocks', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const body = (await route.json()) as {
          path?: string
          op?: 'replace_block' | 'insert_block' | 'delete_block' | 'move_block' | 'patch_block'
          blockId?: string
          block_id?: string
          parentId?: string
          parent_id?: string
          targetParentId?: string
          target_parent_id?: string
          afterBlockId?: string
          after_block_id?: string
          markdown?: string
          node?: Record<string, unknown>
          columns?: { ratios?: number[]; columns: Array<string | Record<string, unknown>[]> }
          table?: { rows: Array<Array<unknown>> }
          attrs?: Record<string, unknown>
          plugin?: string
          data?: Record<string, unknown>
          replace?: boolean
          version?: unknown
        }
        const path = String(body?.path ?? '')
        const version = typeof body?.version === 'number' && Number.isInteger(body.version) ? body.version : undefined
        if (!body?.op) {
          route.send(400, { error: 'op is required' })
          return
        }
        const hasAfter = body.afterBlockId !== undefined || body.after_block_id !== undefined
        const afterBlockId = hasAfter ? String(body.afterBlockId ?? body.after_block_id ?? '').trim() : undefined
        route.send(
          200,
          await db.mutateContentBlock(
            path,
            {
              op: body.op,
              blockId: body.blockId ?? body.block_id,
              parentId: body.parentId ?? body.parent_id,
              targetParentId: body.targetParentId ?? body.target_parent_id,
              afterBlockId,
              markdown: body.markdown,
              node: body.node as never,
              columns: body.columns as never,
              table: body.table as never,
              attrs: body.attrs,
              plugin: body.plugin,
              data: body.data,
              replace: body.replace,
            },
            version,
          ),
        )
      } catch (error) {
        if (error instanceof EditorContentConflictError) {
          route.send(409, {
            error: error.message,
            code: error.code,
            expectedVersion: error.expectedVersion,
            actualVersion: error.actualVersion,
            ...(error.detail?.serverBody !== undefined ? { serverValue: error.detail.serverBody } : {}),
            ...(error.detail?.serverDoc !== undefined ? { serverDoc: error.detail.serverDoc } : {}),
          })
          return
        }
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  ctx.http.route('POST', '/api/db/update', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const parsed = parseContractBody(FSDB_CONTRACTS.update, await route.json())
        if (!parsed.ok) {
          sendValidationError(route, parsed.issues)
          return
        }
        route.send(200, await db.update(String(parsed.data.path ?? ''), parsed.data.content))
      } catch (error) {
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  ctx.http.route('GET', '/api/db/pages/:id/revisions', async (route) => {
    await sendDatabaseRoute(route, () =>
      db.listPageRevisions(decodeURIComponent(String(route.params.id ?? '')), {
        limit: route.query.get('limit') ? Number(route.query.get('limit')) : undefined,
        offset: route.query.get('offset') ? Number(route.query.get('offset')) : undefined,
      }),
    )
  })

  ctx.http.route('GET', '/api/db/pages/:id/revisions/:revId', async (route) => {
    await sendDatabaseRoute(route, () => {
      const revId = Number(route.params.revId)
      if (!Number.isInteger(revId) || revId <= 0) throw new Error('invalid revision id')
      return db.getPageRevision(decodeURIComponent(String(route.params.id ?? '')), revId)
    })
  })

  ctx.http.route('POST', '/api/db/pages/:id/revisions/:revId/restore', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), () =>
      sendDatabaseRoute(route, () => {
        const revId = Number(route.params.revId)
        if (!Number.isInteger(revId) || revId <= 0) throw new Error('invalid revision id')
        return db.restorePageRevision(decodeURIComponent(String(route.params.id ?? '')), revId)
      }),
    )
  })

  ctx.http.route('POST', '/api/db/batch-update', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const parsed = parseContractBody(FSDB_CONTRACTS.batchUpdate, await route.json())
        if (!parsed.ok) {
          sendValidationError(route, parsed.issues)
          return
        }
        const body = parsed.data
        route.send(
          200,
          await db.batchUpdate(String(body.path ?? ''), {
            ids: body.ids,
            viewId: body.viewId ?? body.view_id,
            filter: body.filter,
            q: body.q,
            fields: body.fields,
            updates: body.updates,
            dryRun: body.dryRun ?? body.dry_run,
            maxRecords: body.maxRecords ?? body.max_records,
          }),
        )
      } catch (error) {
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  ctx.http.route('POST', '/api/db/create', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const parsed = parseContractBody(FSDB_CONTRACTS.create, await route.json())
        if (!parsed.ok) {
          sendValidationError(route, parsed.issues)
          return
        }
        const body = parsed.data
        const scope =
          body.scope === 'workspace' ? 'workspace' : body.scope === 'shared' ? 'shared' : body.scope === 'local' ? 'local' : 'personal'
        const created = await db.create(String(body.path ?? ''), body.records ?? body.content, {
          scope: activeDataLocation() === 'device' && scope !== 'shared' ? 'local' : scope,
        })
        route.send(200, created)
      } catch (error) {
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  ctx.http.route('POST', '/api/db/duplicate', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const parsed = parseContractBody(FSDB_CONTRACTS.duplicate, await route.json())
        if (!parsed.ok) {
          sendValidationError(route, parsed.issues)
          return
        }
        const body = parsed.data
        const requestedScope =
          body.scope === 'workspace' ? 'workspace' : body.scope === 'local' ? 'local' : 'personal'
        const effectiveScope = activeDataLocation() === 'device' ? 'local' : requestedScope
        const duplicated = await db.duplicate(String(body.path ?? ''), {
          scope: effectiveScope,
          ...(typeof body.title === 'string' && body.title.trim() ? { title: body.title.trim() } : {}),
        })
        route.send(200, duplicated)
      } catch (error) {
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  ctx.http.route('POST', '/api/db/delete', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const parsed = parseContractBody(FSDB_CONTRACTS.delete, await route.json())
        if (!parsed.ok) {
          sendValidationError(route, parsed.issues)
          return
        }
        route.send(200, await db.remove(String(parsed.data.path ?? ''), asDeleteQuery(parsed.data as Record<string, unknown>)))
      } catch (error) {
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  ctx.http.route('POST', '/api/db/restore', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const parsed = parseContractBody(FSDB_CONTRACTS.restore, await route.json())
        if (!parsed.ok) {
          sendValidationError(route, parsed.issues)
          return
        }
        route.send(200, await db.restore(String(parsed.data.path ?? ''), asDeleteQuery(parsed.data as Record<string, unknown>)))
      } catch (error) {
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  ctx.http.route('GET', '/api/db/trash', async (route) => {
    await sendDatabaseRoute(route, () => db.listTrash())
  })

  ctx.http.route('POST', '/api/page/sandbox/patch', async (route) => {
    await runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
      try {
        const body = (await route.json()) as { path?: string; tagId?: string; values?: unknown }
        route.send(200, await db.patchTagSandbox(String(body?.path ?? ''), String(body?.tagId ?? ''), body?.values))
      } catch (error) {
        const failure = databaseHttpFailure(error)
        route.send(failure.status, failure.body)
      }
    })
  })

  ctx.http.route('POST', '/api/db/action', async (route) => {
    const requestLocale = parseOptionalRequestLocale(route.req?.headers) ?? currentPromptLocale()
    await runWithPromptLocale(requestLocale, () =>
      runWithOriginClientId(extractOriginClientId(route.req?.headers), async () => {
        let path = ''
        let action = ''
        try {
          const parsed = parseContractBody(FSDB_CONTRACTS.action, await route.json())
          if (!parsed.ok) {
            sendValidationError(route, parsed.issues)
            return
          }
          const body = parsed.data
          path = String(body.path ?? '')
          action = String(body.action ?? '')
          const extra =
            body.args && typeof body.args === 'object' && !Array.isArray(body.args)
              ? (body.args as Record<string, unknown>)
              : undefined
          route.send(200, await db.action(path, action, extra))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger('database').warn(`action ${action || '(none)'} ${path || '(none)'}: ${message}`)
          const failure = databaseHttpFailure(error)
          route.send(failure.status, failure.body)
        }
      }),
    )
  })

  ctx.http.route('POST', '/api/db/tool', async (route) => {
    try {
      const body = (await route.json()) as { name?: string; args?: Record<string, unknown> }
      const name = String(body?.name ?? '').trim()
      if (!DATABASE_TOOL_NAMES.has(name)) {
        route.send(400, { error: `unsupported db tool: ${name}` })
        return
      }
      const tools = getToolsPort(ctx)
      if (!tools?.invoke) {
        route.send(503, { error: 'tools service unavailable' })
        return
      }
      const result = await tools.invoke(name, body?.args && typeof body.args === 'object' ? body.args : {})
      route.send(200, { result })
    } catch (error) {
      const failure = databaseHttpFailure(error)
      route.send(failure.status, failure.body)
    }
  })
}
