/**
 * Electron 外壳：把现有的 web 界面装进 BrowserWindow，并在右侧栏的位置叠一个
 * 原生 BrowserView（真 Chromium），用来当「侧栏浏览器」。
 *
 * 设计原则：不改动仓库里现有的任何代码。
 *  - 主窗口就是现在的网页（dev 走 vite，build 走 dist）
 *  - BrowserView 是原生视图，浮在窗口之上，位置由前端通过 IPC 报上来的矩形决定
 *  - 前端侧只需要一个普通页面块插件（按 .inspector-stage-pane 量尺寸即可）
 */

import { app, BrowserWindow, BrowserView, dialog, ipcMain, shell, session } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRollingFileLogger, installElectronCrashHandlers } from './crash-logger.js'
import { resolveSafePrintUrl, sanitizePdfFilename } from './export-pdf-guard.js'
import { availablePort, adoptPackedUserData, seedPluginSandboxes } from './runtime.js'

app.setName('BIU')

const crashLogger = createRollingFileLogger({
  logDir: join(app.getPath('userData'), 'logs'),
})
installElectronCrashHandlers({ app, logger: crashLogger })

const __dirname = dirname(fileURLToPath(import.meta.url))
const electronRoot = join(__dirname, '..')
const repoRoot = app.isPackaged ? join(process.resourcesPath, 'biu') : join(electronRoot, '..')

/** dev 走 Vite；打包后由本地 host 同源托管 UI、API 与 WebSocket。 */
const DEV_URL = process.env.BIU_DEV_URL || 'http://127.0.0.1:5173'
const distIndex = join(electronRoot, '..', 'dist', 'index.html')
const isDev = process.env.BIU_ELECTRON_DEV === '1' || (!app.isPackaged && !existsSync(distIndex) && process.env.BIU_ELECTRON_DEV !== '0')
let hostPort = Number(process.env.PORT || 0)
let hostUrl = process.env.BIU_HOST_URL || `http://127.0.0.1:${hostPort}`

let hostChild: ChildProcess | null = null
let spawnedHost = false

/** 侧栏浏览器那块的原生视图。同一时间只开一个。 */
let view: BrowserView | null = null
let win: BrowserWindow | null = null
let browserPanelReady = false

type DesktopLocale = 'zh-CN' | 'en-US'
type DesktopLocalePreference = 'system' | DesktopLocale

function normalizeDesktopLocale(raw: unknown): DesktopLocale | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/_/g, '-').toLowerCase()
  if (!cleaned || cleaned === 'system' || cleaned === '*') return null
  if (cleaned === 'zh' || cleaned.startsWith('zh-')) return 'zh-CN'
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en-US'
  return null
}

function resolveSystemLocale(): DesktopLocale {
  let raw = ''
  try {
    raw = app.getLocale?.() ?? ''
  } catch {
    raw = ''
  }
  return (
    normalizeDesktopLocale(raw) ??
    normalizeDesktopLocale(Intl.DateTimeFormat().resolvedOptions().locale) ??
    'zh-CN'
  )
}

let uiLocalePreference: DesktopLocalePreference = 'system'
let activeUiLocale: DesktopLocale = resolveSystemLocale()

/** 前端报上来的矩形（CSS 像素，相对窗口内容区）。 */
let rect: { x: number; y: number; width: number; height: number } | null = null
/** 面板没有指针交互需求时（比如被别的 tab 盖住）藏起来。 */
let visible = true

function clampRect(r: { x: number; y: number; width: number; height: number }) {
  if (!win) return r
  const [w, h] = win.getContentSize()
  const x = Math.max(0, Math.round(r.x))
  const y = Math.max(0, Math.round(r.y))
  return {
    x,
    y,
    width: Math.max(1, Math.min(Math.round(r.width), w - x)),
    height: Math.max(1, Math.min(Math.round(r.height), h - y)),
  }
}

function applyBounds() {
  if (!view || !win) return
  if (!rect || !visible) {
    // 尺寸为 0 即不可见；比 removeBrowserView 更省事，也不会丢页面状态
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    return
  }
  view.setBounds(clampRect(rect))
}

function createView() {
  if (!win || view) return
  view = new BrowserView({
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  })
  view.setBackgroundColor('#191919')
  win.addBrowserView(view)
  view.webContents.setWindowOpenHandler(({ url }) => {
    // target=_blank / window.open：仍在这个视图里跳，不要丢给系统浏览器
    if (/^https?:/i.test(url) && view && !view.webContents.isDestroyed()) {
      void view.webContents.loadURL(url)
    }
    return { action: 'deny' }
  })
  attachEvents(view.webContents)
  applyBounds()
}

function destroyView() {
  if (view && win) {
    win.removeBrowserView(view)
    // @ts-expect-error 旧版类型没有 destroy
    view.webContents?.destroy?.()
  }
  view = null
}

/* ---------------- IPC：前端 → 外壳 ---------------- */

type Cmd =
  | { type: 'navigate'; url: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' }
  | { type: 'stop' }
  | { type: 'bounds'; rect: { x: number; y: number; width: number; height: number } }
  | { type: 'visible'; visible: boolean }
  | { type: 'openExternal'; url: string }
  | { type: 'inspect'; x: number; y: number }
  | { type: 'cancelInspect' }
  | { type: 'close' }

/**
 * 跟 core-pick overlay 同一套：pointerdown 起拖、move 画框、up 提交命中。
 * BrowserView 盖住主窗口，主界面的 PickOverlay 收不到访客页指针。
 */
function inspectScript(x: number, y: number) {
  if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0) {
    return `(() => {
      const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)})
      if (!el) return { items: [] }
      return { items: [{
        tag: el.tagName.toLowerCase(),
        id: el.id || '',
        className: typeof el.className === 'string' ? el.className : '',
        text: (el.innerText || el.textContent || '').trim().slice(0, 400),
        html: el.outerHTML.slice(0, 800),
      }] }
    })()`
  }
  return `(() => {
    if (window.__biuPickOff) window.__biuPickOff()
    return new Promise((resolve) => {
      const FILL = 'rgba(91,159,214,.22)'
      const STROKE = 'rgba(91,159,214,.4)'
      const LINE = '#308dbf'
      const DRAG = 6
      const skip = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'HEAD', 'HTML'])
      const root = document.createElement('div')
      root.id = '__biuPickRoot'
      root.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:auto;cursor:crosshair'
      const marquee = document.createElement('div')
      const hover = document.createElement('div')
      const hits = document.createElement('div')
      const boxCss = (border) =>
        'position:absolute;box-sizing:border-box;pointer-events:none;border-radius:3px;border:1px solid ' + border
      marquee.style.cssText = boxCss(LINE) + ';background:' + FILL + ';display:none'
      hover.style.cssText = boxCss(STROKE) + ';background:' + FILL + ';display:none'
      hits.style.cssText = 'position:absolute;inset:0;pointer-events:none'
      root.append(marquee, hover, hits)
      document.documentElement.appendChild(root)
      const prevCursor = document.documentElement.style.cursor
      document.documentElement.style.cursor = 'crosshair'
      const snap = (el) => ({
        tag: el.tagName.toLowerCase(),
        id: el.id || '',
        className: typeof el.className === 'string' ? el.className : '',
        text: (el.innerText || el.textContent || '').trim().slice(0, 400),
        html: el.outerHTML.slice(0, 800),
      })
      const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      const usable = (el) => {
        if (!(el instanceof Element) || skip.has(el.tagName) || root.contains(el)) return false
        const r = el.getBoundingClientRect()
        return r.width >= 4 && r.height >= 4
      }
      const atPoint = (px, py) => {
        for (const el of document.elementsFromPoint(px, py)) {
          if (usable(el) && el !== document.body && el !== document.documentElement) return el
        }
        return null
      }
      const place = (node, r) => {
        node.style.display = 'block'
        node.style.left = r.left + 'px'
        node.style.top = r.top + 'px'
        node.style.width = r.width + 'px'
        node.style.height = r.height + 'px'
      }
      const hitsInRect = (box) => {
        const found = []
        for (const el of document.body.querySelectorAll('*')) {
          if (!usable(el)) continue
          const r = el.getBoundingClientRect()
          if (!overlap({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }, box)) continue
          found.push(el)
        }
        const foundSet = new Set(found)
        const nested = new Set()
        for (const el of found) {
          let parent = el.parentElement
          while (parent) {
            if (foundSet.has(parent)) nested.add(parent)
            parent = parent.parentElement
          }
        }
        return found.filter((el) => !nested.has(el)).slice(0, 40)
      }
      const paintHits = (els) => {
        hits.replaceChildren()
        for (const el of els) {
          const node = document.createElement('div')
          node.style.cssText = boxCss(STROKE) + ';background:' + FILL
          place(node, el.getBoundingClientRect())
          hits.appendChild(node)
        }
      }
      let drag = null
      const finish = (els) => {
        document.documentElement.style.cursor = prevCursor
        root.removeEventListener('pointerdown', onDown, true)
        root.removeEventListener('pointermove', onMove, true)
        root.removeEventListener('pointerup', onUp, true)
        root.removeEventListener('click', onClick, true)
        window.removeEventListener('keydown', onKey, true)
        root.remove()
        window.__biuPickOff = null
        resolve({ items: (els || []).map(snap) })
      }
      const onMove = (ev) => {
        if (drag) {
          const dx = ev.clientX - drag.x
          const dy = ev.clientY - drag.y
          if (!drag.boxed && dx * dx + dy * dy >= DRAG * DRAG) drag.boxed = true
          if (!drag.boxed) return
          hover.style.display = 'none'
          const left = Math.min(drag.x, ev.clientX)
          const top = Math.min(drag.y, ev.clientY)
          const width = Math.abs(ev.clientX - drag.x)
          const height = Math.abs(ev.clientY - drag.y)
          place(marquee, { left, top, width, height })
          paintHits(hitsInRect({ left, top, right: left + width, bottom: top + height }))
          return
        }
        const el = atPoint(ev.clientX, ev.clientY)
        if (!el) {
          hover.style.display = 'none'
          return
        }
        place(hover, el.getBoundingClientRect())
      }
      const onDown = (ev) => {
        if (ev.button !== 0) return
        ev.preventDefault()
        ev.stopPropagation()
        drag = { x: ev.clientX, y: ev.clientY, boxed: false }
      }
      const onUp = (ev) => {
        if (!drag) return
        const started = drag
        drag = null
        ev.preventDefault()
        ev.stopPropagation()
        if (started.boxed) {
          const left = Math.min(started.x, ev.clientX)
          const top = Math.min(started.y, ev.clientY)
          const width = Math.abs(ev.clientX - started.x)
          const height = Math.abs(ev.clientY - started.y)
          finish(hitsInRect({ left, top, right: left + width, bottom: top + height }))
          return
        }
        const el = atPoint(ev.clientX, ev.clientY)
        finish(el ? [el] : [])
      }
      const onClick = (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
      }
      const onKey = (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault()
          finish([])
        }
      }
      window.__biuPickOff = () => finish([])
      root.addEventListener('pointerdown', onDown, true)
      root.addEventListener('pointermove', onMove, true)
      root.addEventListener('pointerup', onUp, true)
      root.addEventListener('click', onClick, true)
      window.addEventListener('keydown', onKey, true)
    })
  })()`
}

function inspectedItems(raw: unknown): Array<{ tag: string; id: string; className: string; text: string; html: string }> {
  if (!raw || typeof raw !== 'object') return []
  if (Array.isArray(raw)) return raw.filter((item) => item && typeof item === 'object') as Array<{
    tag: string
    id: string
    className: string
    text: string
    html: string
  }>
  const rec = raw as { items?: unknown; tag?: unknown }
  if (Array.isArray(rec.items)) return rec.items.filter((item) => item && typeof item === 'object') as Array<{
    tag: string
    id: string
    className: string
    text: string
    html: string
  }>
  if (typeof rec.tag === 'string') return [raw as { tag: string; id: string; className: string; text: string; html: string }]
  return []
}

function send(channel: string, payload: unknown) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

function attachEvents(wc: Electron.WebContents) {
  const emitState = async () => {
    send('biu:browser:state', {
      url: wc.getURL(),
      title: wc.getTitle(),
      canGoBack: wc.canGoBack(),
      canGoForward: wc.canGoForward(),
      loading: wc.isLoading(),
    })
  }
  wc.on('did-start-loading', () => void emitState())
  wc.on('did-stop-loading', () => void emitState())
  wc.on('did-navigate', () => void emitState())
  wc.on('did-navigate-in-page', () => void emitState())
  wc.on('page-title-updated', () => void emitState())
  // 站点拒嵌之类的问题：这里能拿到真实的失败原因，比 iframe 强
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame) return
    send('biu:browser:error', { code, desc, url })
  })
}

ipcMain.handle('biu:get-system-locale', () => resolveSystemLocale())

ipcMain.handle('biu:set-locale', (_event, rawLocale: unknown) => {
  const systemLocale = resolveSystemLocale()
  if (typeof rawLocale === 'string' && rawLocale.trim().toLowerCase() === 'system') {
    uiLocalePreference = 'system'
    activeUiLocale = systemLocale
  } else {
    const normalized = normalizeDesktopLocale(rawLocale)
    if (normalized) {
      uiLocalePreference = normalized
      activeUiLocale = normalized
    }
  }
  return {
    ok: true,
    locale: activeUiLocale,
    preference: uiLocalePreference,
    systemLocale,
  }
})

let pdfExportInFlight = false

ipcMain.handle(
  'biu:export:print-to-pdf',
  async (
    event,
    opts?: { urlPath?: unknown; title?: unknown },
  ): Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }> => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents) {
      return { ok: false, error: 'unauthorized print sender' }
    }
    if (pdfExportInFlight) {
      return { ok: false, error: 'another PDF export is already in progress' }
    }

    const currentUrl = win.webContents.getURL()
    const targetUrl = resolveSafePrintUrl(opts?.urlPath, currentUrl)
    if (!targetUrl) {
      return { ok: false, error: 'invalid print route' }
    }

    pdfExportInFlight = true
    let printWin: BrowserWindow | null = null
    try {
      printWin = new BrowserWindow({
        show: false,
        width: 794,
        height: 1123,
        backgroundColor: '#ffffff',
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
        },
      })

      await printWin.loadURL(targetUrl)

      // Wait for ExportPrintView to finish loading data, fonts, and images (max 15s)
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        if (printWin.isDestroyed()) throw new Error('print window closed')
        const state = (await printWin.webContents.executeJavaScript(
          `(() => ({ ready: window.__BIU_PRINT_READY__ === true, error: typeof window.__BIU_PRINT_ERROR__ === 'string' ? window.__BIU_PRINT_ERROR__ : '' }))()`,
          true,
        )) as { ready?: boolean; error?: string }
        if (state?.error) {
          throw new Error(state.error)
        }
        if (state?.ready) break
        await new Promise((resolve) => setTimeout(resolve, 120))
      }

      const pdfBuf = await printWin.webContents.printToPDF({
        printBackground: true,
        preferCSSPageSize: true,
        pageSize: 'A4',
      })

      const saveRes = await dialog.showSaveDialog(win, {
        defaultPath: sanitizePdfFilename(opts?.title, 'export'),
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
      })
      if (saveRes.canceled || !saveRes.filePath) {
        return { ok: false, canceled: true }
      }
      await writeFile(saveRes.filePath, pdfBuf)
      return { ok: true, filePath: saveRes.filePath }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      if (printWin && !printWin.isDestroyed()) {
        printWin.destroy()
      }
      pdfExportInFlight = false
    }
  },
)

ipcMain.on('biu:browser:cmd', async (_event, cmd: Cmd) => {
  if (cmd.type === 'bounds') {
    rect = cmd.rect
    applyBounds()
    return
  }
  if (cmd.type === 'visible') {
    visible = cmd.visible
    applyBounds()
    return
  }
  if (cmd.type === 'openExternal') {
    if (/^https?:/i.test(cmd.url)) void shell.openExternal(cmd.url)
    return
  }
  if (cmd.type === 'close') {
    destroyView()
    return
  }

  if (cmd.type === 'navigate') {
    const url = cmd.url.trim()
    if (!url || /^about:/i.test(url)) {
      destroyView()
      return
    }
    const fixed = /^https?:\/\//i.test(url) ? url : `https://${url}`
    if (!view) createView()
    if (!view) return
    try {
      await view.webContents.loadURL(fixed)
    } catch (error) {
      send('biu:browser:error', { code: 0, desc: String((error as Error).message || error), url: fixed })
    }
    return
  }

  if (!view) return
  const wc = view.webContents
  if (cmd.type === 'back' && wc.canGoBack()) {
    wc.goBack()
    return
  }
  if (cmd.type === 'forward' && wc.canGoForward()) {
    wc.goForward()
    return
  }
  if (cmd.type === 'reload') {
    wc.reload()
    return
  }
  if (cmd.type === 'stop') {
    wc.stop()
    return
  }
  if (cmd.type === 'cancelInspect') {
    try {
      await wc.executeJavaScript(
        `(() => {
          const off = window.__biuPickOff
          if (typeof off !== 'function') return false
          off()
          return true
        })()`,
        true,
      )
    } catch (error) {
      send('biu:browser:error', { code: 0, desc: String((error as Error).message || error), url: '' })
    }
    return
  }
  if (cmd.type === 'inspect') {
    try {
      const info = await wc.executeJavaScript(inspectScript(cmd.x, cmd.y), true)
      send('biu:browser:inspected', { items: inspectedItems(info) })
    } catch (error) {
      send('biu:browser:error', { code: 0, desc: String((error as Error).message || error), url: '' })
    }
  }
})

/* ---------------- 窗口 ---------------- */

async function createWindow() {
  win = new BrowserWindow({
    title: 'BIU',
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#191919',
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 14 } }
      : {}),
    webPreferences: {
      preload: join(electronRoot, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  win.on('closed', () => {
    view = null
    win = null
  })

  // 窗口变化时重新贴合
  const relayout = () => applyBounds()
  const syncFullscreenClass = () => {
    const current = win
    if (!current || current.webContents.isDestroyed()) return
    const fullscreen = current.isFullScreen()
    void current.webContents
      .executeJavaScript(`document.documentElement.classList.toggle('biu-electron-fullscreen', ${fullscreen})`)
      .catch(() => undefined)
  }
  win.on('resize', relayout)
  win.on('maximize', relayout)
  win.on('unmaximize', relayout)
  win.on('enter-full-screen', () => {
    relayout()
    syncFullscreenClass()
  })
  win.on('leave-full-screen', () => {
    relayout()
    syncFullscreenClass()
  })

  win.webContents.on('did-finish-load', () => {
    void win?.webContents.insertCSS(ELECTRON_CHROME_CSS)
    void win?.webContents.executeJavaScript(
      `document.documentElement.classList.add('biu-electron');document.documentElement.classList.toggle('biu-electron-fullscreen', ${win?.isFullScreen() === true})`,
    )
    void ensureBrowserPanel()
  })

  if (isDev) {
    await win.loadURL(DEV_URL)
    win.webContents.openDevTools({ mode: 'detach' })
  } else {
    await win.loadURL(hostUrl)
  }
}

/** 窗口模式给红绿灯让位；全屏没有红绿灯，不保留左侧空白。 */
const ELECTRON_CHROME_CSS = `
html.biu-electron:not(.biu-electron-fullscreen) .app-side-bar-head-brand {
  padding-left: 86px !important;
}
html.biu-electron:not(.biu-electron-fullscreen) .sidebar-flyout-host.is-collapsed.is-flyout-open .app-side-bar-head-brand,
html.biu-electron:not(.biu-electron-fullscreen) .sidebar-flyout-host.is-collapsed:hover .app-side-bar-head-brand {
  padding-left: 12px !important;
}
html.biu-electron .app-side-bar-head,
html.biu-electron .chat-view-header {
  -webkit-app-region: drag;
}
html.biu-electron .app-side-bar-head button,
html.biu-electron .app-side-bar-head a,
html.biu-electron .app-side-bar-head input,
html.biu-electron .app-side-bar-head [role="tablist"],
html.biu-electron .chat-view-header button,
html.biu-electron .chat-view-header a,
html.biu-electron .chat-view-header input,
html.biu-electron .inspector-add {
  -webkit-app-region: no-drag;
}
html.biu-electron .app-shell {
  position: relative;
}
html.biu-electron:not(.biu-electron-fullscreen) .app-shell.is-sidebar-collapsed > main > .app-stage-pane.is-active > .chat-view-header,
html.biu-electron:not(.biu-electron-fullscreen) .app-shell.is-sidebar-collapsed > main > .app-stage-pane.is-active .fsdb-right > .chat-view-header,
html.biu-electron:not(.biu-electron-fullscreen) .app-shell.is-left-hidden > main > .app-stage-pane.is-active > .chat-view-header,
html.biu-electron:not(.biu-electron-fullscreen) .app-shell.is-left-hidden > main > .app-stage-pane.is-active .fsdb-right > .chat-view-header {
  padding-left: 86px;
  box-sizing: border-box;
}
html.biu-electron:not(.biu-electron-fullscreen) .app-shell.is-sidebar-collapsed::before,
html.biu-electron:not(.biu-electron-fullscreen) .app-shell.is-left-hidden::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  z-index: 90;
  width: 86px;
  height: 44px;
  -webkit-app-region: drag;
}
`

async function ensureBrowserPanel() {
  if (browserPanelReady) return
  const host = hostUrl
  for (let i = 0; i < 25; i += 1) {
    try {
      const readRes = await fetch(`${host}/api/db/read?path=${encodeURIComponent('/plugins/page-browser')}`)
      if (readRes.status === 404) return
      if (!readRes.ok) throw new Error(`page-browser read failed: ${readRes.status}`)
      const readBody = (await readRes.json().catch(() => ({}))) as {
        value?: { installed?: boolean; running?: boolean; sandbox?: boolean }
      }
      const row = readBody.value
      if (row?.running) {
        browserPanelReady = true
        return
      }
      if (!row?.installed) {
        if (!row?.sandbox) return
        const pack = await fetch(`${host}/api/db/action`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: '/plugins/page-browser', action: 'pack' }),
        })
        if (!pack.ok) throw new Error(`page-browser pack failed: ${pack.status}`)
        const packed = (await pack.json().catch(() => ({}))) as { value?: { running?: boolean } }
        if (packed.value?.running) {
          browserPanelReady = true
          return
        }
      }
      const start = await fetch(`${host}/api/db/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: '/plugins/page-browser', action: 'start' }),
      })
      if (start.ok) {
        browserPanelReady = true
        return
      }
    } catch {
      /* host 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
}

async function waitForHost(ms = 60_000) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    try {
      const response = await fetch(`${hostUrl}/api/db/stat?path=/`)
      if (response.ok) return
    } catch {
      /* external host 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`host ${hostUrl} did not start`)
}

function waitForHostReady(child: ChildProcess, ms = 60_000) {
  return new Promise<number>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      child.off('message', onMessage)
      child.off('exit', onExit)
    }
    const onMessage = (message: unknown) => {
      const ready = message as { type?: unknown; port?: unknown }
      const port = Number(ready?.port)
      if (ready?.type !== 'biu:host-ready' || !Number.isInteger(port) || port <= 0) return
      cleanup()
      resolve(port)
    }
    const onExit = (code: number | null) => {
      cleanup()
      reject(new Error(`packed host exited before ready (${code})`))
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('packed host did not report ready'))
    }, ms)
    child.on('message', onMessage)
    child.once('exit', onExit)
  })
}

function stopHost() {
  if (!spawnedHost || !hostChild) return
  spawnedHost = false
  hostChild.kill()
  hostChild = null
}

/** 打包后没有外挂 npm start，由 Electron 用同一份 Node 跑预编译 host。 */
async function startHost() {
  if (isDev) return
  if (process.env.BIU_HOST_URL) {
    const remote = new URL(process.env.BIU_HOST_URL)
    hostPort = Number(remote.port || (remote.protocol === 'https:' ? 443 : 80))
    hostUrl = remote.origin
    await waitForHost()
    return
  }
  const entry = join(repoRoot, 'host', 'index.mjs')
  if (!existsSync(entry)) {
    throw new Error(`packed host missing: ${entry}`)
  }
  const hostBind = process.env.HTTP_HOST || '0.0.0.0'
  const preferredPort = Number.isInteger(hostPort) && hostPort > 0 ? hostPort : 3141
  const requestedPort = await availablePort(preferredPort, hostBind)
  const home = app.getPath('userData')
  const workspace = process.env.CORDIS_WORKSPACE || join(home, 'workspace')
  const pluginDir = process.env.BIU_PLUGIN_DIR || join(workspace, '.plugin')
  const pluginDevDir = process.env.BIU_PLUGIN_DEV_DIR || join(workspace, '.plugin-dev')
  const pluginVersionsDir = process.env.BIU_PLUGIN_VERSIONS_DIR || join(workspace, '.plugin-versions')
  adoptPackedUserData(repoRoot, home, workspace)
  seedPluginSandboxes(join(repoRoot, '.plugin-dev'), pluginDevDir)
  const child = spawn(process.execPath, [entry], {
    cwd: repoRoot,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: {
      ...process.env,
      UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || '16',
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(requestedPort),
      BIU_PORT_FALLBACK: '1',
      BIU_ONLINE: '0',
      HTTP_HOST: hostBind,
      // 局域网分享复用经过账号鉴权的工作台端口，不再启动第二个 listener。
      SHARE_PORT: String(requestedPort),
      BIU_HOME: home,
      CORDIS_WORKSPACE: workspace,
      BIU_PLUGIN_DIR: pluginDir,
      BIU_PLUGIN_DEV_DIR: pluginDevDir,
      BIU_PLUGIN_VERSIONS_DIR: pluginVersionsDir,
      BIU_PLUGIN_STATE: process.env.BIU_PLUGIN_STATE || join(pluginDir, 'store.json'),
      BIU_LOCALE: activeUiLocale,
    },
  })
  hostChild = child
  spawnedHost = true
  child.on('error', (error) => {
    if (spawnedHost) {
      console.error('[electron] host process error:', error)
      crashLogger.error('host-child-error', error.message, { stack: error.stack, hostPort })
    }
  })
  child.on('exit', (code, signal) => {
    if (spawnedHost) {
      console.error(`[electron] host exited ${code}`)
      crashLogger.error('host-child-exit', `Unexpected host child exit (code=${code ?? 'null'}, signal=${signal ?? 'null'})`, {
        code,
        signal,
        hostPort,
      })
    }
  })
  hostPort = await waitForHostReady(child)
  hostUrl = `http://127.0.0.1:${hostPort}`
}

// 默认不暴露 Electron 的 CDP，避免测试脚本把主窗口误认成 Headless Chrome。
// 确实需要调试 Electron 时，通过环境变量显式指定独立端口。
const electronCdpPort = process.env.BIU_ELECTRON_CDP_PORT?.trim()
if (isDev && electronCdpPort) {
  const port = Number(electronCdpPort)
  if (Number.isInteger(port) && port > 0 && port <= 65535) {
    app.commandLine.appendSwitch('remote-debugging-port', String(port))
  } else {
    console.warn(`[electron] ignored invalid BIU_ELECTRON_CDP_PORT: ${electronCdpPort}`)
  }
}

// 容器 / 无用户命名空间的 Linux 上 Chromium 沙箱会直接起不来
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('no-sandbox')
  app.commandLine.appendSwitch('disable-gpu-sandbox')
}

app
  .whenReady()
  .then(async () => {
    // 允许被嵌的话就允许；这里只是让一些站少弹无谓的告警
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(true))
    await startHost()
    await createWindow()
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    crashLogger.error('boot-error', message, {
      ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
    })
    console.error('[electron] boot failed:', error)
  })

app.on('before-quit', () => {
  stopHost()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) void createWindow()
})
