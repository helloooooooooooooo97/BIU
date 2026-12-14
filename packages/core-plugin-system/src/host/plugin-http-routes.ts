import { createHash } from 'node:crypto'
import type { Context } from 'cordis'
import { getAccountService } from '@biu/host-account'
import { localizePluginMetadata, readPluginLocales } from '@biu/host-hub'
import {
  buildCorsHeaders,
  encodeHttpPayloadAsync,
  matchesIfNoneMatch,
  mergeVaryHeader,
  parseRequestLocale,
  sendNotModified,
} from '@biu/host-http'
import { currentAccountId, currentRequestWorkspaceId, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { storeFileCacheControl } from './plugin-manifest-io.ts'
import { rbacEnforced } from './plugin-store-types.ts'
import type { PluginStoreService } from './store.ts'

export function registerPluginStoreRoutes(ctx: Context, store: PluginStoreService) {
  ctx.http.route('GET', '/api/plugin-store/files/:id/:file', async (route) => {
    try {
      const requestedWorkspace = String(route.query.get('workspaceId') ?? currentRequestWorkspaceId()).trim()
      if (rbacEnforced() && !currentAccountId()) {
        route.send(401, { error: '需要登录' })
        return
      }
      if (rbacEnforced() && !requestedWorkspace) {
        route.send(400, { error: '需要空间' })
        return
      }
      const requestedVersion = route.query.get('v')
      const body = await runWithRequestWorkspace(requestedWorkspace, () =>
        store.readInstalledFile(route.params.id, route.params.file, requestedVersion),
      )
      const mime = route.params.file.endsWith('.js')
        ? 'text/javascript; charset=utf-8'
        : 'application/json; charset=utf-8'
      const rawBuf = Buffer.from(body, 'utf8')
      const contentHash = createHash('sha256').update(rawBuf).digest('hex').slice(0, 16)
      const etag = `"${contentHash}"`
      const cacheControl = storeFileCacheControl(requestedVersion)
      if (matchesIfNoneMatch(route.req.headers['if-none-match'], etag)) {
        sendNotModified(route.req, route.res, {
          etag,
          'cache-control': cacheControl,
        })
        return
      }
      const { body: outBuf, encoding } = await encodeHttpPayloadAsync(
        rawBuf,
        mime,
        route.req.headers['accept-encoding'],
        {
          cacheKey: `plugin-store:${route.params.id}:${route.params.file}:${contentHash}`,
          staticQuality: 5,
        },
      )
      const corsHeaders = buildCorsHeaders(route.req.headers.origin)
      const headers: Record<string, string> = {
        ...corsHeaders,
        'content-type': mime,
        'content-length': String(outBuf.length),
        etag,
        'cache-control': cacheControl,
      }
      if (encoding) {
        headers['content-encoding'] = encoding
      }
      const mergedVary = mergeVaryHeader(
        route.res.getHeader('vary'),
        corsHeaders.Vary,
        encoding ? 'Accept-Encoding' : undefined,
      )
      if (mergedVary) {
        headers.Vary = mergedVary
      } else {
        delete headers.Vary
      }
      route.res.writeHead(200, headers)
      route.res.end(outBuf)
    } catch {
      route.send(404, { error: 'not found' })
    }
  })

  ctx.http.route('GET', '/api/plugin-store/:id/versions', async (route) => {
    try {
      route.send(200, await store.listVersions(route.params.id))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/install-version', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { version?: string }
      route.send(200, await store.installVersion(route.params.id, body.version))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/uninstall-mine', async (route) => {
    try {
      route.send(200, await store.uninstallMyInstall(route.params.id))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/rollback-source', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as {
        ref?: string
        sourceHash?: string
        version?: string
        repack?: boolean
      }
      const ref = String(body.ref ?? body.sourceHash ?? body.version ?? '').trim()
      if (!ref) {
        route.send(400, { error: '缺少要回溯的快照 ref（如 s1 / v1 / 哈希）' })
        return
      }
      route.send(200, await store.rollbackSource(route.params.id, ref, { repack: body.repack === true }))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/takedown', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { active?: boolean; reason?: string }
      if (body.active === false) {
        route.send(200, await store.liftTakedown(route.params.id))
      } else {
        route.send(200, await store.takedownPlugin(route.params.id, String(body.reason ?? '')))
      }
    } catch (error) {
      route.send(403, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('GET', '/api/plugin-store/:id/download', async (route) => {
    try {
      const requestedWorkspace = String(route.query.get('workspaceId') ?? currentRequestWorkspaceId()).trim()
      const requestedVersion = route.query.get('v') ?? undefined
      const pack = await (requestedWorkspace
        ? runWithRequestWorkspace(requestedWorkspace, () => store.downloadReleaseZip(route.params.id, requestedVersion))
        : store.downloadReleaseZip(route.params.id, requestedVersion))
      route.res.writeHead(200, {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${pack.filename}"`,
        'content-length': String(pack.buffer.length),
        'cache-control': 'no-store',
      })
      route.res.end(pack.buffer)
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/upload-zip', async (route) => {
    try {
      const body = (await route.json()) as {
        base64?: string
        pluginId?: string
        submitPublic?: boolean
        note?: string
      }
      const b64 = String(body?.base64 ?? '').trim()
      if (!b64) {
        route.send(400, { error: '缺少 ZIP 文件内容（base64）' })
        return
      }
      const buf = Buffer.from(b64, 'base64')
      route.send(
        200,
        await store.importPluginZip(buf, {
          pluginId: body.pluginId ? String(body.pluginId) : undefined,
          submitPublic: body.submitPublic === true,
          note: body.note ? String(body.note) : undefined,
        }),
      )
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('GET', '/api/plugin-store/marketplace', async (route) => {
    try {
      const refresh = route.query.get('refresh') === '1' || route.query.get('refresh') === 'true'
      const locale = parseRequestLocale(route.req)
      route.res.setHeader('vary', mergeVaryHeader(route.res.getHeader('vary'), 'Accept-Language, X-Biu-Locale'))
      route.send(200, await store.listPublicMarketplace({ refresh, locale }))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/install-registry', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { id?: string; autoStart?: boolean }
      const id = String(body.id ?? '').trim()
      if (!id) {
        route.send(400, { error: '缺少插件 id' })
        return
      }
      route.send(200, await store.installFromRegistry(id, { autoStart: body.autoStart !== false }))
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/import-github', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as {
        url?: string
        pluginId?: string
        sha256?: string
        submitPublic?: boolean
        note?: string
        autoStart?: boolean
      }
      const url = String(body.url ?? '').trim()
      if (!url) {
        route.send(400, { error: '缺少 GitHub 插件链接（url）' })
        return
      }
      route.send(
        200,
        await store.importFromGitHub({
          url,
          pluginId: body.pluginId ? String(body.pluginId) : undefined,
          sha256: body.sha256 ? String(body.sha256) : undefined,
          submitPublic: body.submitPublic === true,
          note: body.note ? String(body.note) : undefined,
          autoStart: body.autoStart !== false,
        }),
      )
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/:id/submit-public', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { version?: string; note?: string }
      route.send(
        200,
        await store.submitPublicPlugin(
          route.params.id,
          body.version ? String(body.version) : undefined,
          String(body.note ?? ''),
        ),
      )
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('GET', '/api/plugin-store/admin/public-plugins', async (route) => {
    try {
      route.send(200, await store.listPublicPluginAdminData())
    } catch (error) {
      route.send(403, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/admin/public-submissions/:submissionId/review', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as {
        approve?: boolean
        promoteBuiltin?: boolean
        reviewNote?: string
      }
      route.send(
        200,
        await store.reviewPublicPluginSubmission(route.params.submissionId, {
          approve: body.approve === true,
          promoteBuiltin: body.promoteBuiltin === true,
          reviewNote: String(body.reviewNote ?? ''),
        }),
      )
    } catch (error) {
      route.send(403, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('POST', '/api/plugin-store/admin/public-plugins/:id/revoke', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { version?: string }
      route.send(
        200,
        await store.revokePublicPlugin(route.params.id, body.version ? String(body.version) : undefined),
      )
    } catch (error) {
      route.send(403, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('GET', '/api/plugins/catalog', async (route) => {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const locale = parseRequestLocale(route.req)
    route.res.setHeader('vary', mergeVaryHeader(route.res.getHeader('vary'), 'Accept-Language, X-Biu-Locale'))
    const account = getAccountService(ctx)?.store
    const isMember =
      accountId && workspaceId && account
        ? typeof account.isMemberAsync === 'function'
          ? await account.isMemberAsync(accountId, workspaceId)
          : account.isMember?.(accountId, workspaceId)
        : false
    const canManagePackages = !rbacEnforced() || Boolean(isMember)
    const visible = (await store.list()).filter((item) => !item.builtin && !store.isBuiltin(item.id))
    const plugins = await Promise.all(
      visible.map(async (item) => {
        const locales =
          (await readPluginLocales(store.pluginPath(item.id))) ??
          (await readPluginLocales(store.sandboxPath(item.id)))
        const localized = localizePluginMetadata({ name: item.name, blurb: item.blurb, locales }, locale)
        const assigned = Boolean(
          accountId && workspaceId && account
            ? typeof account.canAccessPluginAsync === 'function'
              ? await account.canAccessPluginAsync(accountId, workspaceId, item.id)
              : account.canAccessPlugin?.(accountId, workspaceId, item.id)
            : false,
        )
        return {
          id: item.id,
          name: localized.name,
          blurb: localized.blurb,
          version: item.codeVersion ?? '',
          versionLabel: item.versionLabel ?? '',
          latestVersion: item.latestVersion ?? item.codeVersion ?? '',
          latestVersionLabel: item.latestVersionLabel ?? item.versionLabel ?? '',
          detached: Boolean(item.detached),
          hasWeb: item.hasWeb,
          hasHost: item.hasHost,
          available: item.enabled,
          assigned,
          ...(canManagePackages ? { running: item.running, bytes: item.bytes, updatedAt: item.updatedAt } : {}),
        }
      }),
    )
    route.send(200, { plugins, canManagePackages })
  })
}
