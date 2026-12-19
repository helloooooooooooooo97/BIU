import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { apiFetch } from '@biu/web-client/api-client'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import {
  AdjustmentsHorizontalIcon,
  ArrowDownTrayIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DocumentTextIcon,
  HashtagIcon,
  MoonIcon,
  SunIcon,
} from '@heroicons/react/24/outline'
import { HeadlessDismiss } from '@biu/biu-ui'
import { useT } from '@biu/public-i18n/react'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import { ShareOwnerCorner } from './share-owner-corner.tsx'

export { registerShareOwnerExtra } from './share-owner-corner.tsx'
import { parseSharePath, sharePublicPath, type ShareSnapshot } from '../share-snapshot.ts'
import { readLanMemberId } from './lan-member.ts'
import { parsePageBanner } from '../page-banner.ts'
import { RecordDetail } from './record-detail.tsx'
import { recordPickKind } from './pick-dom.ts'
import { contentToMarkdown, markdownFileName, recordToMarkdown, zipMarkdownPack } from './export-markdown.ts'
import { ensureFsdbStyle } from './fsdb-style.ts'
import { CrumbTrail } from './crumb-trail.tsx'
import { buildCrumbs, type CrumbTarget } from './sidebar-nav.ts'
import { crumbRecordLabel, recordPreviewEmoji } from './sidebar-preview.ts'
import { PageBanner } from './page-banner.tsx'
import { TableGlyph } from './table-glyph.tsx'
import { applyShareQuery, loadShareQuery, saveShareQuery, shareQueryFromView, type ShareQueryState } from './share-query.ts'
import { collectQueryFields } from '../query-logic.ts'
import { ShareViewQueryBar } from './share-view-bar.tsx'
import { ShareCell, ShareListTable } from './share-table.tsx'
import { applyPagePrefs, getPagePrefs, SHARE_PAGE_PREFS, subscribePageWidth, type PagePrefs } from './page-width.ts'
import { LayoutPrefsMenu } from './layout-prefs-menu.tsx'
import { PagerSizeControl } from './pager-size.tsx'
import { normalizePageSize } from './saved-view.ts'

function passwordKey(token: string) {
  return `fsdb.share.pw:${token}`
}

function readShareTheme(): 'light' | 'dark' {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

function persistShareTheme(mode: 'light' | 'dark') {
  const root = document.documentElement
  root.classList.toggle('dark', mode === 'dark')
  root.classList.toggle('light', mode === 'light')
  const meta = document.querySelector('meta[name="color-scheme"]')
  if (meta) meta.setAttribute('content', mode)
}

function shareHeaders(password = '') {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (password) headers['x-share-password'] = password
  const lan = readLanMemberId()
  if (lan) headers['x-lan-member'] = lan
  return headers
}

async function loadSnapshot(
  token: string,
  password = '',
  extra: { recordId?: string; contents?: 'all' } = {},
): Promise<ShareSnapshot | { needsPassword: true } | { error: string }> {
  const query =
    extra.contents === 'all'
      ? '?contents=all'
      : extra.recordId
        ? `?record=${encodeURIComponent(extra.recordId)}`
        : ''
  try {
    const res = await apiFetch(`/api/share/${encodeURIComponent(token)}${query}`, {
      method: password ? 'POST' : 'GET',
      headers: shareHeaders(password),
      body: password ? JSON.stringify({ password }) : undefined,
    })
    const text = await res.text()
    let body: ShareSnapshot & { needsPassword?: boolean; error?: string }
    try {
      body = JSON.parse(text) as ShareSnapshot & { needsPassword?: boolean; error?: string }
    } catch {
      return { error: res.ok ? fsT('share.page.unreadableData') : `${res.status} ${res.statusText}` }
    }
    if (res.status === 401 || body.needsPassword) return { needsPassword: true }
    if (!res.ok) return { error: body.error || res.statusText }
    return body
  } catch (error) {
    return { error: String(error) }
  }
}

async function loadShareContent(token: string, recordId: string, password = '') {
  const headers = shareHeaders(password)
  const query = password ? `?password=${encodeURIComponent(password)}` : ''
  try {
    const res = await apiFetch(`/api/share/${encodeURIComponent(token)}/content/${encodeURIComponent(recordId)}${query}`, { headers })
    if (!res.ok) return { id: recordId, content: null as unknown, pluginIds: [] as string[], assets: [] as string[] }
    return (await res.json()) as { id: string; content: unknown; pluginIds?: string[]; assets?: string[] }
  } catch {
    return { id: recordId, content: null as unknown, pluginIds: [] as string[], assets: [] as string[] }
  }
}

function rewriteAssetUrls(value: unknown, token: string, password: string, recordId = ''): unknown {
  if (typeof value === 'string') {
    const q = new URLSearchParams()
    if (password) q.set('password', password)
    if (recordId) q.set('record', recordId)
    const suffix = q.toString() ? `?${q}` : ''
    return value.replace(/\/api\/(?:db|page|doc)\/file\//g, `/api/share/${encodeURIComponent(token)}/file/`).replace(
      /(\/api\/share\/[^/]+\/file\/[^\s"'?]+)/g,
      (_, url: string) => (suffix && !url.includes('?') ? `${url}${suffix}` : url),
    )
  }
  if (Array.isArray(value)) return value.map((item) => rewriteAssetUrls(item, token, password, recordId))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = rewriteAssetUrls(item, token, password, recordId)
    return out
  }
  return value
}

function rewriteBanner(value: unknown, token: string, password: string, recordId = '') {
  return parsePageBanner(rewriteAssetUrls(value, token, password, recordId))
}

export function ShareRoot({
  chrome,
  chromeFor,
  loadPlugins,
}: {
  chrome?: CollectionChrome
  chromeFor?: (collection: string) => CollectionChrome | undefined
  loadPlugins?: (token: string, pluginIds: string[], password: string) => Promise<void>
} = {}) {
  const location = useLocation()
  const parsed = parseSharePath(location.pathname)
  if (!parsed) return null
  return (
    <SharePage
      token={parsed.token}
      recordId={parsed.recordId}
      chrome={chrome}
      chromeFor={chromeFor}
      loadPlugins={loadPlugins}
    />
  )
}

function downloadShareFile(blob: Blob, name: string) {
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = href
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(href)
}

function readStoredSharePassword(token: string) {
  try {
    return readStorageString(passwordKey(token), 'session') ?? ''
  } catch {
    return ''
  }
}

function SharePage({
  token,
  recordId,
  chrome,
  chromeFor,
  loadPlugins,
}: {
  token: string
  recordId: string
  chrome?: CollectionChrome
  chromeFor?: (collection: string) => CollectionChrome | undefined
  loadPlugins?: (token: string, pluginIds: string[], password: string) => Promise<void>
}) {
  ensureFsdbStyle()
  const t = useT(FS_NAMESPACE)
  const navigate = useNavigate()
  const [password, setPassword] = useState(() => readStoredSharePassword(token))
  const [draft, setDraft] = useState('')
  const [locked, setLocked] = useState(false)
  const [error, setError] = useState('')
  const [snapshot, setSnapshot] = useState<ShareSnapshot | null>(null)
  const [downloadOpen, setDownloadOpen] = useState(false)
  const [layoutOpen, setLayoutOpen] = useState(false)
  const [ownerOpen, setOwnerOpen] = useState(false)
  const [pluginsReady, setPluginsReady] = useState(false)
  const [pagePrefs, setPagePrefs] = useState<PagePrefs>(SHARE_PAGE_PREFS)
  const pageWidth = pagePrefs.wide ? 'full' : 'max'
  const [theme, setTheme] = useState(readShareTheme)
  const [reload, setReload] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  useLayoutEffect(() => {
    applyPagePrefs(pagePrefs)
  }, [pagePrefs])
  useEffect(() => () => applyPagePrefs(getPagePrefs()), [])
  useEffect(() => subscribePageWidth(() => applyPagePrefs(pagePrefs)), [pagePrefs])
  function changeSharePrefs(patch: Partial<PagePrefs>) {
    setPagePrefs((current) => ({ ...current, ...patch }))
  }
  const layoutRef = useRef<HTMLDivElement>(null)
  const downloadRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let alive = true
    if (reload) setRefreshing(true)
    void loadSnapshot(token, password).then((next) => {
      if (!alive) return
      setRefreshing(false)
      if ('needsPassword' in next) {
        setLocked(true)
        setSnapshot(null)
        return
      }
      if ('error' in next) {
        setError(next.error)
        setSnapshot(null)
        return
      }
      setLocked(false)
      setSnapshot(next)
      if (password) {
        try {
          writeStorageString(passwordKey(token), password, { area: 'session' })
        } catch {
          /* ignore */
        }
      }
    })
    return () => {
      alive = false
    }
  }, [token, password, reload])

  useEffect(() => {
    if (!snapshot) {
      setPluginsReady(false)
      return
    }
    if (!loadPlugins) {
      setPluginsReady(true)
      return
    }
    let alive = true
    setPluginsReady(false)
    void loadPlugins(token, snapshot.pluginIds ?? [], password).finally(() => {
      if (alive) setPluginsReady(true)
    })
    return () => {
      alive = false
    }
  }, [loadPlugins, password, snapshot, token])

  useEffect(() => {
    if (!snapshot || !recordId) return
    if (Object.prototype.hasOwnProperty.call(snapshot.contents, recordId)) return
    let alive = true
    void loadShareContent(token, recordId, password).then((got) => {
      if (!alive) return
      setSnapshot((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          contents: { ...prev.contents, [got.id]: got.content },
          pluginIds: [...new Set([...(prev.pluginIds ?? []), ...(got.pluginIds ?? [])])],
          assets: [...new Set([...(prev.assets ?? []), ...(got.assets ?? [])])],
        }
      })
    })
    return () => {
      alive = false
    }
  }, [snapshot, recordId, token, password])

  const [queryState, setQueryState] = useState<ShareQueryState | null>(null)
  useEffect(() => {
    if (!snapshot || snapshot.kind !== 'view') {
      setQueryState(null)
      return
    }
    setQueryState(loadShareQuery(token, shareQueryFromView(snapshot.view)))
  }, [snapshot, token])
  useEffect(() => {
    if (!queryState || snapshot?.kind !== 'view') return
    saveShareQuery(token, queryState)
  }, [queryState, snapshot, token])
  const [page, setPage] = useState(0)
  const pageSize = normalizePageSize(queryState?.pageSize)
  useEffect(() => {
    setPage(0)
  }, [token, pageSize, queryState?.q, queryState?.sorts, queryState?.filterTree])
  const queryFields = useMemo(
    () => collectQueryFields(queryState?.sorts, queryState?.filterTree, snapshot?.schema?.labelField ?? 'title'),
    [queryState?.filterTree, queryState?.sorts, snapshot?.schema?.labelField],
  )

  const selected = useMemo(() => {
    if (!snapshot) return null
    if (snapshot.kind === 'record') {
      if (recordId) return snapshot.records.find((row) => row.id === recordId) ?? null
      return snapshot.records[0] ?? null
    }
    if (!recordId) return null
    return snapshot.records.find((row) => row.id === recordId) ?? null
  }, [snapshot, recordId])

  if (error) {
    return (
      <div className="fsdb-share-page" data-testid="fsdb-share-page">
        <div className="fsdb-share-gate">
          <h1>{t('share.page.cannotOpen')}</h1>
          <p>{error}</p>
        </div>
      </div>
    )
  }

  if (locked) {
    return (
      <div className="fsdb-share-page" data-testid="fsdb-share-page">
        <form
          className="fsdb-dlg"
          data-testid="fsdb-share-gate"
          onSubmit={(event) => {
            event.preventDefault()
            setPassword(draft)
          }}
        >
          <div className="fsdb-dlg-title">{t('share.page.lockedTitle')}</div>
          <p className="fsdb-dlg-body">{t('share.page.lockedDesc')}</p>
          <input
            className="fsdb-dlg-input"
            type="password"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={t('share.page.passwordPlaceholder')}
            data-testid="fsdb-share-gate-password"
          />
          <div className="fsdb-dlg-actions">
            <button type="submit" className="fsdb-dlg-ok">{t('share.page.unlockSubmit')}</button>
          </div>
        </form>
      </div>
    )
  }

  if (!snapshot || !pluginsReady) {
    return (
      <div className="fsdb-share-page fsdb-share-loading" data-testid="fsdb-share-page">
        <span className="fsdb-share-spinner" role="status" aria-label={t('share.page.loadingAria')} />
      </div>
    )
  }

  const schema = snapshot.schema
  const live = snapshot
  const isCollectionShare = snapshot.kind === 'view'
  const listed = isCollectionShare && queryState
    ? applyShareQuery(snapshot.records, schema, queryState, snapshot.contents, snapshot.tags)
    : snapshot.records
  const total = listed.length
  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1)
  const safePage = Math.min(page, lastPage)
  const grouped = Boolean(isCollectionShare && snapshot.view?.groupBy)
  const paged = isCollectionShare && !grouped ? listed.slice(safePage * pageSize, safePage * pageSize + pageSize) : listed
  const shown = selected ?? (snapshot.kind === 'record' ? snapshot.records[0] : null)
  const detailChrome = chromeFor?.(snapshot.collection) ?? chrome
  if (recordId && !shown) {
    return (
      <div className="fsdb-share-page" data-testid="fsdb-share-page">
        <div className="fsdb-share-gate">
          <h1>{t('share.page.cannotOpen')}</h1>
          <p>{t('share.page.recordMissing')}</p>
        </div>
      </div>
    )
  }

  async function downloadShare() {
    const packed =
      live.records.length > 1 && live.records.some((row) => !Object.prototype.hasOwnProperty.call(live.contents, row.id))
        ? await loadSnapshot(token, password, { contents: 'all' })
        : live
    if (!packed || 'error' in packed || 'needsPassword' in packed) return
    const files = packed.records.map((row) => ({
      name: markdownFileName(row),
      text: recordToMarkdown(row, contentToMarkdown(packed.contents[row.id])),
    }))
    if (files.length === 1) {
      downloadShareFile(new Blob([files[0]!.text], { type: 'text/markdown;charset=utf-8' }), files[0]!.name)
      return
    }
    downloadShareFile(zipMarkdownPack(files), 'share.zip')
  }

  function downloadPluginZip(id: string) {
    const href = `/api/share/${encodeURIComponent(token)}/plugin/${encodeURIComponent(id)}`
    const link = document.createElement('a')
    link.href = password ? `${href}?password=${encodeURIComponent(password)}` : href
    link.download = `${id}.zip`
    document.body.appendChild(link)
    link.click()
    link.remove()
  }

  const parentField = schema.parentField || 'parentId'
  const rootRecord = snapshot.kind === 'record' ? snapshot.records[0] ?? null : null
  const recordById = new Map(snapshot.records.map((row) => [String(row.id), row]))
  const recordTreeTrail = (() => {
    if (snapshot.kind !== 'record' || !shown || snapshot.records.length <= 1) return []
    const trail: typeof snapshot.records = []
    const seen = new Set<string>()
    let cursor: (typeof snapshot.records)[number] | undefined = shown
    let depth = 0
    while (cursor && depth < 32) {
      const id = String(cursor.id)
      if (seen.has(id)) break
      seen.add(id)
      trail.unshift(cursor)
      const parentId = String(cursor[parentField] ?? '').trim()
      cursor = parentId ? recordById.get(parentId) : undefined
      depth += 1
    }
    if (rootRecord && trail[0]?.id !== rootRecord.id) {
      trail.unshift(rootRecord)
    }
    return trail
  })()
  const shownSubpages = (() => {
    if (snapshot.kind !== 'record' || !shown || snapshot.records.length <= 1) return []
    const shownId = String(shown.id)
    const direct = snapshot.records.filter(
      (row) => String(row.id) !== shownId && String(row[parentField] ?? '').trim() === shownId,
    )
    return direct
  })()
  const subpageCountByParent = (() => {
    const counts = new Map<string, number>()
    if (snapshot.kind !== 'record' || snapshot.records.length <= 1) return counts
    for (const row of snapshot.records) {
      const p = String(row[parentField] ?? '').trim()
      if (p) counts.set(p, (counts.get(p) ?? 0) + 1)
    }
    return counts
  })()

  function openShareRecord(id: string) {
    if (!id || id === shown?.id) return
    if (live.kind === 'record' && rootRecord && id === String(rootRecord.id)) {
      navigate(sharePublicPath(token))
      return
    }
    navigate(sharePublicPath(token, id))
  }

  function openShareTarget(target: CrumbTarget) {
    if (target.kind === 'record') {
      navigate(sharePublicPath(token, target.recordId))
      return
    }
    navigate(sharePublicPath(token))
  }

  const canCopy = snapshot.allowCopy !== false
  const pluginIds = snapshot.sharePlugins ? snapshot.pluginIds ?? [] : []
  const canDownload = canCopy || pluginIds.length > 0
  const viewIndex = shown && isCollectionShare ? listed.findIndex((row) => row.id === shown.id) : -1
  const viewNav = isCollectionShare && listed.length > 1
  const tableLabel = snapshot.collectionLabel || snapshot.title
  const crumbs = isCollectionShare
    ? buildCrumbs({
        collection: snapshot.collection,
        collectionLabel: tableLabel,
        tables: [{ path: snapshot.collection, label: tableLabel }],
        viewId: snapshot.viewId || '',
        viewName: snapshot.title,
        views: [{ id: snapshot.viewId, name: snapshot.title }],
        recordId: shown?.id,
        recordLabel: shown ? crumbRecordLabel(shown, schema.labelField) : undefined,
        records: snapshot.records.map((row) => ({
          id: row.id,
          label: crumbRecordLabel(row, schema.labelField),
          emoji: recordPreviewEmoji(row),
        })),
      })
    : []

  return (
    <div
      className={`fsdb-share-page fsdb-page${pageWidth === 'full' ? ' is-full-width' : ''}`}
      data-testid="fsdb-share-page"
    >
      <header className="chat-view-header">
        <div className="chat-view-header-left">
          {crumbs.length ? (
            <CrumbTrail
              crumbs={crumbs}
              canCreateView={false}
              canCreateRecord={false}
              collapseToLeaf
              onPick={openShareTarget}
            />
          ) : recordTreeTrail.length > 1 ? (
            <nav className="fsdb-share-subcrumbs" aria-label={t('share.page.subcrumbsAria')} data-testid="fsdb-share-subcrumbs">
              {recordTreeTrail.map((item, idx) => {
                const isLast = idx === recordTreeTrail.length - 1
                const itemLabel = crumbRecordLabel(item, schema.labelField)
                return (
                  <span key={item.id} className="fsdb-share-subcrumb">
                    {idx > 0 ? <ChevronRightIcon aria-hidden className="size-3.5 fsdb-share-subcrumb-sep" /> : null}
                    {isLast ? (
                      <span className="is-current">{itemLabel}</span>
                    ) : (
                      <button type="button" onClick={() => openShareRecord(String(item.id))}>
                        {itemLabel}
                      </button>
                    )}
                  </span>
                )
              })}
            </nav>
          ) : (
            <div className="chat-view-project">
              <span className="chat-view-project-name">{snapshot.title}</span>
            </div>
          )}
        </div>
        <div className="chat-view-header-right">
          {viewNav && shown ? (
            <div className="fsdb-share-record-nav" data-testid="fsdb-share-record-nav">
              <button
                type="button"
                className="chat-view-header-expand"
                title={t('share.page.prevRecord')}
                aria-label={t('share.page.prevRecord')}
                disabled={viewIndex <= 0}
                onClick={() => {
                  const prev = listed[Math.max(0, viewIndex - 1)]
                  if (prev) navigate(sharePublicPath(token, prev.id))
                }}
              >
                <ChevronLeftIcon aria-hidden className="size-4" />
              </button>
              <button
                type="button"
                className="chat-view-header-expand"
                title={t('share.page.nextRecord')}
                aria-label={t('share.page.nextRecord')}
                disabled={viewIndex < 0 || viewIndex >= listed.length - 1}
                onClick={() => {
                  const next = listed[Math.min(listed.length - 1, viewIndex + 1)]
                  if (next) navigate(sharePublicPath(token, next.id))
                }}
              >
                <ChevronRightIcon aria-hidden className="size-4" />
              </button>
            </div>
          ) : null}
          <div className="fsdb-layout-wrap" ref={layoutRef}>
            <button
              type="button"
              className={`chat-view-header-expand${layoutOpen ? ' is-active' : ''}`}
              title={t('share.page.layoutConfig')}
              aria-label={t('share.page.layoutConfig')}
              aria-haspopup="menu"
              aria-expanded={layoutOpen}
              data-testid="fsdb-share-layout"
              onClick={() => setLayoutOpen((open) => !open)}
            >
              <AdjustmentsHorizontalIcon aria-hidden className="size-4" />
            </button>
            {layoutOpen ? (
              <HeadlessDismiss onDismiss={() => setLayoutOpen(false)} insideRef={layoutRef}>
                <LayoutPrefsMenu prefs={pagePrefs} testPrefix="fsdb-share-layout" onChange={changeSharePrefs} />
              </HeadlessDismiss>
            ) : null}
          </div>
          {canDownload ? (
            <div className="fsdb-share-res-wrap" ref={downloadRef}>
              <button
                type="button"
                className={`chat-view-header-expand${downloadOpen ? ' is-active' : ''}`}
                title={t('share.page.download')}
                aria-label={t('share.page.download')}
                aria-haspopup="menu"
                aria-expanded={downloadOpen}
                data-testid="fsdb-share-download"
                onClick={() => setDownloadOpen((open) => !open)}
              >
                <ArrowDownTrayIcon aria-hidden className="size-4" />
              </button>
              {downloadOpen ? (
                <HeadlessDismiss onDismiss={() => setDownloadOpen(false)} insideRef={downloadRef}>
                  <div className="fsdb-share-res-pop" role="menu" data-testid="fsdb-share-download-pop">
                    {canCopy ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="fsdb-share-dl-item"
                        data-testid="fsdb-share-download-pages"
                        onClick={() => {
                          void downloadShare()
                          setDownloadOpen(false)
                        }}
                      >
                        {live.records.length === 1 ? t('share.page.downloadMarkdown') : t('share.page.downloadAllZip')}
                      </button>
                    ) : null}
                    {pluginIds.length ? (
                      <>
                        {canCopy ? <p className="fsdb-share-dl-label">{t('share.page.pluginsHeading')}</p> : null}
                        {pluginIds.map((id) => (
                          <button
                            key={id}
                            type="button"
                            role="menuitem"
                            className="fsdb-share-dl-item"
                            onClick={() => {
                              downloadPluginZip(id)
                              setDownloadOpen(false)
                            }}
                          >
                            {id}
                          </button>
                        ))}
                      </>
                    ) : null}
                  </div>
                </HeadlessDismiss>
              ) : null}
            </div>
          ) : null}
          <button
            type="button"
            className="chat-view-header-expand"
            title={theme === 'dark' ? t('share.page.lightMode') : t('share.page.darkMode')}
            aria-label={theme === 'dark' ? t('share.page.lightMode') : t('share.page.darkMode')}
            data-testid="fsdb-share-theme"
            onClick={() => {
              const next = theme === 'dark' ? 'light' : 'dark'
              persistShareTheme(next)
              setTheme(next)
            }}
          >
            {theme === 'dark' ? <SunIcon aria-hidden className="size-4" /> : <MoonIcon aria-hidden className="size-4" />}
          </button>
        </div>
      </header>
      <div className="fsdb-right">
      <div className="fsdb-share-body fsdb-right-body">
      <div className="app-pane-in">
      {shown ? (
        <>
        <RecordDetail
          selected={{
            ...shown,
            emoji: typeof shown.emoji === 'string' ? (rewriteAssetUrls(shown.emoji, token, password, shown.id) as string) : shown.emoji,
            banner: rewriteBanner(shown.banner, token, password, shown.id) ?? shown.banner,
          }}
          schema={schema}
          chrome={detailChrome}
          collectionPath={snapshot.collection}
          recordKind={recordPickKind(String(snapshot.collection || '').replace(/^\//, ''))}
          draft={{}}
          detailBody={rewriteAssetUrls(snapshot.contents[shown.id], token, password, shown.id)}
          labelOf={(row) => crumbRecordLabel(row, schema.labelField)}
          renderCell={(row, key, field) => (
            <ShareCell
              row={row}
              fieldKey={key}
              field={field}
              records={listed}
              collection={snapshot.collection}
              schema={schema}
              chrome={detailChrome}
              onOpenLink={openShareRecord}
              tags={snapshot.tags}
            />
          )}
          setDraft={() => undefined}
          writeOne={() => undefined}
          writePatch={() => undefined}
          onOpenRecord={openShareRecord}
          readOnly
          headingOutline
          onPrev={
            viewNav
              ? () => {
                  const prev = listed[Math.max(0, viewIndex - 1)]
                  if (prev) navigate(sharePublicPath(token, prev.id))
                }
              : undefined
          }
          onNext={
            viewNav
              ? () => {
                  const next = listed[Math.min(listed.length - 1, viewIndex + 1)]
                  if (next) navigate(sharePublicPath(token, next.id))
                }
              : undefined
          }
          canPrev={viewIndex > 0}
          canNext={viewIndex >= 0 && viewIndex < listed.length - 1}
        />
        {shownSubpages.length > 0 ? (
          <section className="fsdb-share-subpages" aria-label={t('share.page.subpages')} data-testid="fsdb-share-subpages">
            <h2>{t('share.page.subpages')}</h2>
            <ul>
              {shownSubpages.map((child) => {
                const emoji = recordPreviewEmoji(child)
                const childTitle = crumbRecordLabel(child, schema.labelField)
                const nestedCount = subpageCountByParent.get(String(child.id)) ?? 0
                return (
                  <li key={child.id}>
                    <button
                      type="button"
                      className="fsdb-share-subpage-item"
                      onClick={() => openShareRecord(String(child.id))}
                    >
                      <span className="fsdb-share-subpage-icon" aria-hidden>
                        {emoji || <DocumentTextIcon className="size-4" />}
                      </span>
                      <span className="fsdb-share-subpage-title">{childTitle}</span>
                      {nestedCount > 0 ? <span className="fsdb-share-subpage-count">{nestedCount}</span> : null}
                      <ChevronRightIcon aria-hidden className="size-4 fsdb-share-subpage-arrow" />
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        ) : null}
        </>
      ) : (
        <div className="tasks-main fsdb-main fsdb-share-list" data-testid="fsdb-share-list">
          {(() => {
            const banner = rewriteBanner(snapshot.banner, token, password)
            return banner ? <PageBanner value={banner} writable={false} title={snapshot.title} /> : null
          })()}
          <div className="fsdb-detail-icon-slot">
            <span className="fsdb-detail-title-icon" aria-hidden>
              <TableGlyph className="size-16" />
            </span>
          </div>
          <div className="fsdb-detail-title-row">
            <div className="fsdb-detail-title-block">
              <h1 className="fsdb-detail-title">{snapshot.title}</h1>
            </div>
          </div>
          {isCollectionShare && queryState ? (
            <ShareViewQueryBar
              schema={schema}
              records={snapshot.records}
              state={queryState}
              onChange={setQueryState}
              refreshing={refreshing}
              onRefresh={() => setReload((n) => n + 1)}
              tags={snapshot.tags}
            />
          ) : null}
          <div className="fsdb-workspace">
            <div className="fsdb-stage">
              <ShareListTable
                schema={schema}
                view={snapshot.view}
                records={paged}
                collection={snapshot.collection}
                chrome={detailChrome}
                columns={queryState?.columns}
                wrap={queryState?.wrap}
                truncate={queryState?.truncate}
                queryFields={queryFields}
                onOpen={(id) => navigate(sharePublicPath(token, id))}
                onOpenLink={openShareRecord}
                tags={snapshot.tags}
              />
              {paged.length === 0 ? <p className="fsdb-empty">{t('share.page.emptyRecords')}</p> : null}
            </div>
            <div className="fsdb-pager" data-testid="fsdb-share-pager">
              <span className="fsdb-pager-meta" title={total ? t('share.page.totalRecords', { count: total }) : t('share.page.emptyRecords')}>
                <HashtagIcon aria-hidden className="size-[14px]" />
                <span>{total}</span>
              </span>
              <div className="fsdb-pager-nav">
                {queryState ? (
                  <PagerSizeControl
                    pageSize={pageSize}
                    onChange={(size) => setQueryState({ ...queryState, pageSize: size })}
                  />
                ) : null}
                <button
                  type="button"
                  className="tasks-icon-btn"
                  aria-label={t('share.page.prevPage')}
                  disabled={safePage <= 0}
                  onClick={() => setPage((prev) => Math.max(0, prev - 1))}
                >
                  <ChevronLeftIcon aria-hidden className="size-[14px]" />
                </button>
                <button
                  type="button"
                  className="tasks-icon-btn"
                  aria-label={t('share.page.nextPage')}
                  disabled={total <= 0 || (safePage + 1) * pageSize >= total || (paged.length > 0 && paged.length < pageSize)}
                  onClick={() => setPage((prev) => prev + 1)}
                >
                  <ChevronRightIcon aria-hidden className="size-[14px]" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      </div>
      </div>
      </div>
      <ShareOwnerCorner owner={snapshot.owner} open={ownerOpen} onOpenChange={setOwnerOpen} />
    </div>
  )
}
