import { ArrowsPointingInIcon, ArrowsPointingOutIcon } from '@heroicons/react/16/solid'
import { Excalidraw } from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'
import { createPortal } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

export const name = 'page-excalidraw'
export const inject = ['blockEditor']

type BlockEditor = {
    registerBlock: (spec: {
      kind: string
      plugin: string
      label: string
      blockType?: string
      blockTypeLabel?: string
      hint?: string
      aliases?: string[]
      defaults?: () => Record<string, unknown>
      View: (props: { data: Record<string, unknown>; update: (p: Record<string, unknown>) => void; writable: boolean }) => unknown
    }) => void
}

type Scene = {
  elements?: unknown[]
  appState?: Record<string, unknown>
  files?: Record<string, unknown>
}

type DrawApi = {
  refresh: () => void
  scrollToContent?: (target?: unknown, opts?: { fitToContent?: boolean; animate?: boolean }) => void
  updateScene?: (data: {
    elements?: unknown
    appState?: Record<string, unknown>
    captureUpdate?: unknown
  }) => void
  addFiles?: (files: unknown[]) => void
}

function emptyScene(): Scene {
  return { elements: [], appState: { showWelcomeScreen: false }, files: {} }
}

const VIEWPORT_KEYS = new Set([
  'scrollX',
  'scrollY',
  'zoom',
  'width',
  'height',
  'offsetLeft',
  'offsetTop',
  'cursorButton',
  'scrolledOutside',
  'isLoading',
  'showWelcomeScreen',
  'zenModeEnabled',
  'viewModeEnabled',
])

function withoutCollab(appState: unknown): Record<string, unknown> {
  if (!appState || typeof appState !== 'object' || Array.isArray(appState)) return {}
  const { collaborators: _c, ...rest } = appState as Record<string, unknown>
  for (const key of VIEWPORT_KEYS) delete rest[key]
  return rest
}

function parseScene(raw: unknown): Scene {
  if (!raw || typeof raw !== 'object') return emptyScene()
  const o = raw as Scene
  return {
    elements: Array.isArray(o.elements) ? o.elements : [],
    appState: withoutCollab(o.appState),
    files: o.files && typeof o.files === 'object' ? o.files : {},
  }
}

function assetName(file: string) {
  return file.replace(/^assets\//, '')
}

function resolvePageResourcePath(el: HTMLElement | null): string {
  const host = (el?.closest('[data-live-path], [data-page-path], [data-page-record]') ??
    (typeof document !== 'undefined' ? document.querySelector('.page-editor') : null)) as HTMLElement | null
  if (!host) return ''
  const stamped = String(host.dataset.livePath || host.dataset.pagePath || '').trim()
  if (stamped) return stamped
  const rec = String(host.dataset.pageRecord || '').trim()
  return rec ? `/pages/${rec}` : ''
}

function assetFileUrl(name: string, path: string, bust = false) {
  const params = new URLSearchParams()
  if (path) params.set('path', path)
  if (bust) params.set('t', String(Date.now()))
  const query = params.toString()
  return `/api/db/file/${encodeURIComponent(name)}${query ? `?${query}` : ''}`
}

function normalizeEtag(raw: unknown) {
  return String(raw ?? '').replace(/^W\//, '').replaceAll('"', '').trim()
}

async function etagFromResponse(res: Response) {
  const header = normalizeEtag(res.headers.get('etag'))
  if (header) return header
  try {
    const text = await res.clone().text()
    if (!text) return ''
    const parsed = JSON.parse(text) as { etag?: unknown }
    return normalizeEtag(parsed?.etag)
  } catch {
    return ''
  }
}

async function loadScene(file: string, path = '', bust = false): Promise<{ scene: Scene; etag: string }> {
  const name = assetName(file)
  const resolvedPath = path || resolvePageResourcePath(null)
  const headers: Record<string, string> = {}
  if (resolvedPath) headers['x-biu-resource-path'] = resolvedPath
  const res = await fetch(assetFileUrl(name, resolvedPath, bust), { headers })
  if (res.status === 404) {
    const scene = emptyScene()
    if (!resolvedPath) return { scene, etag: '' }
    const created = await fetch(assetFileUrl(name, resolvedPath), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-biu-resource-path': resolvedPath,
      },
      body: JSON.stringify(scene),
    })
    const etag = created.ok ? await etagFromResponse(created) : ''
    return { scene, etag }
  }
  if (!res.ok) return { scene: emptyScene(), etag: '' }
  const etag = await etagFromResponse(res)
  try {
    return { scene: parseScene(JSON.parse(await res.text())), etag }
  } catch {
    return { scene: emptyScene(), etag }
  }
}

function isSceneFile(file: string) {
  return /\.(json|excalidraw)$/i.test(String(file ?? '').trim())
}

type SaveSceneResult =
  | { ok: true; etag: string }
  | { ok: false; conflict: boolean; etag: string }

async function saveScene(file: string, scene: Scene, etag: string, path = ''): Promise<SaveSceneResult> {
  if (!isSceneFile(file)) return { ok: false, conflict: false, etag }
  const name = assetName(file)
  const resolvedPath = path || resolvePageResourcePath(null)
  if (!resolvedPath) return { ok: false, conflict: false, etag }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-biu-resource-path': resolvedPath,
  }
  if (etag) headers['If-Match'] = `"${etag}"`
  try {
    const res = await fetch(assetFileUrl(name, resolvedPath), {
      method: 'PUT',
      headers,
      body: JSON.stringify(scene),
    })
    if (res.status === 409) {
      return { ok: false, conflict: true, etag: (await etagFromResponse(res)) || etag }
    }
    if (!res.ok) return { ok: false, conflict: false, etag }
    return { ok: true, etag: (await etagFromResponse(res)) || etag }
  } catch {
    return { ok: false, conflict: false, etag }
  }
}

function fitView(api: DrawApi | null) {
  if (!api) return
  api.refresh?.()
  api.scrollToContent?.(undefined, { fitToContent: true, animate: false })
}

/** 等布局落到真实宽高后再适配；缩略 320×280 时若仍沿用放大态的 zoom/scroll 会看到一片空。 */
function fitViewAfterLayout(api: DrawApi | null) {
  if (!api) return
  requestAnimationFrame(() => {
    requestAnimationFrame(() => fitView(api))
  })
}

function readAppTheme(): 'light' | 'dark' {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

function useAppTheme() {
  const [theme, setTheme] = useState(readAppTheme)
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readAppTheme()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])
  return theme
}

const UI_OPTIONS = { canvasActions: { loadScene: false, saveToActiveFile: false } } as const

type Host = {
  file: string
  path: string
  el: HTMLDivElement
  root: Root | null
  refs: number
  ready: Promise<Host>
  initialData: { elements: never; appState: Record<string, unknown>; files: never } | null
  lastScene: Scene | null
  etag: string
  pending: ReturnType<typeof setTimeout> | null
  saveQueue: Promise<void>
  quietUntil: number
  ignoreChangeUntil: number
  appliedEtag: string
  api: DrawApi | null
  expanded: boolean
  sync?: () => void
  onCollapse?: () => void
}

const hosts = new Map<string, Host>()
let syncQueued = false

function cancelPending(host: Host) {
  if (!host.pending) return
  clearTimeout(host.pending)
  host.pending = null
}

function sceneData(scene: Scene) {
  return {
    elements: (scene.elements ?? []) as never,
    appState: {
      ...withoutCollab(scene.appState),
      isLoading: false,
      showWelcomeScreen: false,
      zenModeEnabled: false,
      viewModeEnabled: false,
      collaborators: new Map(),
    },
    files: (scene.files ?? {}) as never,
  }
}

function applyScene(host: Host, scene: Scene, etag: string) {
  if (etag && host.appliedEtag === etag) return
  host.etag = etag
  host.appliedEtag = etag
  host.lastScene = scene
  host.initialData = sceneData(scene)
  const until = Date.now() + 1200
  host.quietUntil = until
  host.ignoreChangeUntil = until
  const data = host.initialData
  if (host.api?.updateScene) {
    host.api.updateScene({
      elements: data.elements,
      appState: withoutCollab(scene.appState),
      captureUpdate: 'NEVER',
    })
    const files = scene.files && typeof scene.files === 'object' ? Object.values(scene.files) : []
    if (files.length) host.api.addFiles?.(files)
    return
  }
  paintHost(host)
}

async function reloadHost(file: string) {
  const host = hosts.get(file)
  if (!host) return
  cancelPending(host)
  const loaded = await loadScene(file, host.path, true)
  if (hosts.get(file) !== host) return
  applyScene(host, loaded.scene, loaded.etag)
}

if (typeof window !== 'undefined') {
  window.addEventListener('biu:asset-changed', ((event: Event) => {
    const detail = (event as CustomEvent<{ name?: string; etag?: string }>).detail
    const name = String(detail?.name ?? '')
    if (!name) return
    for (const [file, host] of hosts) {
      if (assetName(file) !== name && file !== name) continue
      if (Date.now() < host.quietUntil) continue
      if (detail?.etag && (host.appliedEtag === detail.etag || host.etag === detail.etag)) continue
      cancelPending(host)
      void reloadHost(file)
    }
  }) as EventListener)
}

function queueHostSync() {
  if (syncQueued) return
  syncQueued = true
  requestAnimationFrame(() => {
    syncQueued = false
    for (const host of hosts.values()) host.sync?.()
  })
}

function stampHostChrome(host: Host) {
  const el = host.el
  el.dataset.excalidrawHost = host.file
  el.dataset.excalidrawExpanded = host.expanded ? '1' : '0'
}

/** 卸下或卸载时先藏起来再挂到 body，避免 inset:0 铺满视口闪一下全屏。 */
function parkHost(host: Host) {
  host.expanded = false
  const el = host.el
  stampHostChrome(host)
  el.style.cssText =
    'position:fixed;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;inset:auto'
  if (el.parentElement !== document.body) document.body.appendChild(el)
}

function placeHost(host: Host, slot: HTMLElement | null) {
  const el = host.el
  stampHostChrome(host)
  if (host.expanded) {
    if (el.parentElement !== document.body) document.body.appendChild(el)
    el.style.cssText =
      'position:fixed;inset:var(--biu-size-control-lg) 0 0 0;width:auto;height:auto;z-index:9992;pointer-events:auto;visibility:visible;overflow:hidden;isolation:isolate;background:var(--biu-color-bg)'
    return
  }
  if (!slot?.isConnected) {
    parkHost(host)
    return
  }
  const moved = el.parentElement !== slot
  if (moved) slot.appendChild(el)
  const live = Boolean(slot.closest('.page-host-view'))
  el.style.cssText = live
    ? 'position:absolute;inset:0;width:100%;height:100%;z-index:2;pointer-events:auto;visibility:visible;overflow:hidden;isolation:isolate;background:var(--biu-color-bg)'
    : 'position:absolute;inset:0;width:100%;height:100%;z-index:2;pointer-events:none;visibility:visible;overflow:hidden;isolation:isolate;background:var(--biu-color-bg)'
  // 缩略态始终 fit：从全屏收回或首次挂上时，都不能沿用放大态视口
  fitViewAfterLayout(host.api)
}

function paintHost(host: Host) {
  stampHostChrome(host)
  if (!host.root || !host.initialData) return
  host.root.render(
    <PersistentDraw file={host.file} initialData={host.initialData} expanded={host.expanded} />,
  )
}

function retainHost(file: string, path = '') {
  const current = hosts.get(file)
  if (current) {
    current.refs += 1
    if (path) current.path = path
    return current
  }
  const el = document.createElement('div')
  el.dataset.excalidrawHost = file
  el.dataset.excalidrawExpanded = '0'
  document.body.appendChild(el)
  const host: Host = {
    file,
    path,
    el,
    root: null,
    refs: 1,
    ready: Promise.resolve(null as unknown as Host),
    initialData: null,
    lastScene: null,
    etag: '',
    pending: null,
    saveQueue: Promise.resolve(),
    quietUntil: 0,
    ignoreChangeUntil: 0,
    appliedEtag: '',
    api: null,
    expanded: false,
  }
  host.ready = loadScene(file, path).then((loaded) => {
    if (hosts.get(file) !== host) return host
    const scene = loaded.scene
    host.etag = loaded.etag
    host.appliedEtag = loaded.etag
    const until = Date.now() + 1200
    host.quietUntil = until
    host.ignoreChangeUntil = until
    host.initialData = sceneData(scene)
    host.lastScene = scene
    host.root = createRoot(el)
    paintHost(host)
    return host
  })
  hosts.set(file, host)
  if (hosts.size === 1) {
    window.addEventListener('scroll', queueHostSync, true)
    window.addEventListener('resize', queueHostSync)
  }
  return host
}

function releaseHost(file: string) {
  const host = hosts.get(file)
  if (!host) return
  host.refs -= 1
  if (host.refs > 0) return
  queueMicrotask(() => {
    if (host.refs > 0) return
    host.root?.unmount()
    host.el.remove()
    hosts.delete(file)
    if (!hosts.size) {
      window.removeEventListener('scroll', queueHostSync, true)
      window.removeEventListener('resize', queueHostSync)
    }
  })
}

function PersistentDraw(props: {
  file: string
  initialData: NonNullable<Host['initialData']>
  expanded: boolean
}) {
  const file = props.file
  const theme = useAppTheme()
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastSaved = useRef('')
  const etagRef = useRef(hosts.get(file)?.etag ?? '')
  const apiRef = useRef<DrawApi | null>(null)
  const bindApi = useCallback((api: DrawApi | null) => {
    apiRef.current = api
    const hosted = hosts.get(file)
    if (hosted) hosted.api = api
    if (!api) return
    // API 就绪时：放大态退出 zenMode/viewMode 确保工具条显示，缩略态始终 fit
    if (hosted?.expanded) {
      api.updateScene?.({ appState: { zenModeEnabled: false, viewModeEnabled: false }, captureUpdate: 'NEVER' })
      api.refresh?.()
      fitViewAfterLayout(api)
      return
    }
    fitViewAfterLayout(api)
  }, [file])
  const onChange = useCallback((elements: unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => {
    if (!file) return
    const next: Scene = {
      elements,
      appState: withoutCollab(appState),
      files,
    }
    const raw = JSON.stringify(next)
    const hosted = hosts.get(file)
    if (hosted) {
      etagRef.current = hosted.etag
      hosted.lastScene = next
    }
    if (hosted && Date.now() < hosted.ignoreChangeUntil) {
      lastSaved.current = raw
      return
    }
    if (raw === lastSaved.current) return
    lastSaved.current = raw
    if (pending.current) clearTimeout(pending.current)
    pending.current = setTimeout(() => {
      const hostedNow = hosts.get(file)
      if (hostedNow) hostedNow.pending = null
      const runSave = async () => {
        const liveBefore = hosts.get(file)
        const currentEtag = liveBefore?.etag || etagRef.current
        const currentPath = liveBefore?.path || resolvePageResourcePath(null)
        const result = await saveScene(file, next, currentEtag, currentPath)
        const live = hosts.get(file)
        if (result.ok) {
          etagRef.current = result.etag
          if (live) {
            live.etag = result.etag
            live.appliedEtag = result.etag
            live.quietUntil = Date.now() + 1200
          }
          return
        }
        if (result.conflict) {
          if (result.etag) {
            etagRef.current = result.etag
            if (live) live.etag = result.etag
          }
          if (live?.pending || lastSaved.current !== raw) return
          void reloadHost(file)
          return
        }
        if (lastSaved.current === raw) lastSaved.current = ''
      }
      if (hostedNow) {
        hostedNow.saveQueue = hostedNow.saveQueue.then(runSave, runSave)
      } else {
        void runSave()
      }
    }, 400)
    const hostedPending = hosts.get(file)
    if (hostedPending) hostedPending.pending = pending.current
  }, [file])

  useEffect(() => {
    if (props.expanded) {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') hosts.get(props.file)?.onCollapse?.()
      }
      window.addEventListener('keydown', onKey)
      apiRef.current?.updateScene?.({
        appState: { zenModeEnabled: false, viewModeEnabled: false },
        captureUpdate: 'NEVER',
      })
      apiRef.current?.refresh?.()
      fitViewAfterLayout(apiRef.current)
      return () => window.removeEventListener('keydown', onKey)
    }
    // 从放大收回缩略：视口还停在 144% 等缩放，必须重新 fit 才能看见图
    fitViewAfterLayout(apiRef.current)
    return undefined
  }, [props.expanded, props.file])

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        isolation: 'isolate',
        overflow: 'hidden',
      }}
    >
      <Excalidraw
        theme={theme}
        initialData={props.initialData as never}
        viewModeEnabled={false}
        zenModeEnabled={!props.expanded}
        UIOptions={UI_OPTIONS as never}
        onChange={onChange as never}
        excalidrawAPI={bindApi as never}
      />
    </div>
  )
}

function BoardKindIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden>
      <rect
        x="1.75"
        y="2.2"
        width="12.5"
        height="11.6"
        rx="2.4"
        stroke="var(--biu-color-ink-purple)"
        strokeWidth="1.4"
      />
      <circle cx="5.2" cy="5.55" r="1.15" stroke="var(--biu-color-ink-purple)" strokeWidth="1.25" />
      <path
        d="M4.15 10.15c1.7-2.85 2.55-.75 3.85.4 1.5 1.3 2.15-3 4.75-3.85"
        stroke="var(--biu-color-ink-purple)"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function DrawTools(props: { expanded: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="page-slide-icon"
      tabIndex={-1}
      data-page-block-expand=""
      data-testid="excalidraw-expand"
      title={props.expanded ? '缩小' : '放大'}
      aria-label={props.expanded ? '缩小' : '放大'}
      onMouseDown={(event) => event.preventDefault()}
      onClick={props.onToggle}
    >
      {props.expanded ? (
        <ArrowsPointingInIcon aria-hidden className="page-slide-ico" />
      ) : (
        <ArrowsPointingOutIcon aria-hidden className="page-slide-ico" />
      )}
    </button>
  )
}

function NavTitle({
  value,
  readOnly,
  onCommit,
}: {
  value: string
  readOnly?: boolean
  onCommit: (next: string) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => {
    setDraft(value)
  }, [value])
  const commit = () => {
    const next = draft.trim()
    if (!next || next === value) {
      setDraft(value)
      return
    }
    onCommit(next)
  }
  return (
    <input
      className="page-block-expand-nav-title"
      data-testid="excalidraw-title"
      data-biu-ignore
      readOnly={readOnly}
      value={draft}
      placeholder="标题"
      aria-label="标题"
      onMouseDown={(event) => event.stopPropagation()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          event.currentTarget.blur()
        }
        if (event.key === 'Escape') {
          setDraft(value)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

function DrawSideBar(props: {
  expanded: boolean
  onToggle: () => void
  title: string
  readOnly?: boolean
  onTitle: (next: string) => void
}) {
  const tools = <DrawTools expanded={props.expanded} onToggle={props.onToggle} />
  return (
    <div
      className="page-block-expand-nav"
      data-testid={props.expanded ? 'excalidraw-expand-nav' : 'excalidraw-side-bar'}
      data-biu-ignore
      style={props.expanded ? { position: 'fixed', top: 0, left: 0, right: 0, zIndex: 9993 } : undefined}
    >
      <div className="page-block-expand-nav-type" data-testid="excalidraw-type-icon" title="画板" aria-label="画板">
        <BoardKindIcon />
      </div>
      <NavTitle value={props.title} readOnly={props.readOnly} onCommit={props.onTitle} />
      <div className="page-block-expand-nav-tools">{tools}</div>
    </div>
  )
}

function Board(props: { data: Record<string, unknown>; update: (p: Record<string, unknown>) => void; writable: boolean; selected?: boolean }) {
  const file = String(props.data.file || '')
  const [expanded, setExpanded] = useState(false)
  const slotRef = useRef<HTMLDivElement>(null)

  const updateRef = useRef(props.update)
  updateRef.current = props.update
  useEffect(() => {
    if (!file) {
      updateRef.current({ file: `assets/excalidraw-${crypto.randomUUID().slice(0, 8)}.json` })
    }
  }, [file])

  useLayoutEffect(() => {
    if (!file) return
    retainHost(file, resolvePageResourcePath(slotRef.current))
    return () => {
      const host = hosts.get(file)
      if (host) parkHost(host)
      releaseHost(file)
    }
  }, [file])

  useLayoutEffect(() => {
    if (!file) return
    const host = hosts.get(file)
    if (!host) return
    const resolvedPath = resolvePageResourcePath(slotRef.current)
    if (resolvedPath) host.path = resolvedPath
    let active = true
    host.expanded = expanded
    host.onCollapse = () => setExpanded(false)
    host.sync = () => {
      host.expanded = expanded
      placeHost(host, slotRef.current)
    }
    void host.ready.then(() => {
      if (!active || hosts.get(file) !== host) return
      paintHost(host)
      host.sync?.()
    })
    host.sync()
    return () => {
      active = false
      if (host.onCollapse) host.onCollapse = undefined
      if (host.sync) host.sync = undefined
    }
  }, [file, expanded])

  if (!file) return <div className="text-sm text-[var(--muted-foreground)]">正在创建画板文件…</div>

  const title = String(props.data.title ?? '').trim() || '画板'
  const bar = (
    <DrawSideBar
      expanded={expanded}
      onToggle={() => setExpanded((v) => !v)}
      title={title}
      readOnly={!props.writable}
      onTitle={(next) => props.update({ title: next })}
    />
  )

  return (
    <div
      data-testid="page-excalidraw"
      data-excalidraw-selected={props.selected ? '1' : undefined}
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'visible',
        background: 'var(--biu-color-bg)',
        boxSizing: 'border-box',
        border: 'none',
        borderRadius: 0,
      }}
    >
      {expanded ? createPortal(bar, document.body) : bar}
      <div ref={slotRef} style={{ position: 'relative', height: 280, overflow: 'hidden', borderRadius: 8 }} />
    </div>
  )
}

export function apply(ctx: { blockEditor: BlockEditor }) {
  ctx.blockEditor.registerBlock({
    kind: 'excalidraw',
    plugin: name,
    label: '画板',
    blockType: 'excalidraw',
    blockTypeLabel: '画板',
    hint: '手绘白板，放大后编辑',
    aliases: ['excalidraw', 'draw', '白板', '画板', 'board'],
    assets: ['file'],
    defaults: () => ({ file: `assets/excalidraw-${crypto.randomUUID().slice(0, 8)}.json`, title: '画板' }),
    View: Board,
  })
}
