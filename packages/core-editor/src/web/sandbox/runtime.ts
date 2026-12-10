import React from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import {
  compileSandboxSource,
  hasForbiddenModuleSyntax,
  looksLikeJsx,
  stripReactImports,
  transpileJsx,
  type SandboxCompileResult,
} from '@biu/web-sandbox/compile'
import { RenderBoundary } from '@biu/biu-ui/render-boundary'
import { sandboxGlobals } from './gate.ts'
import { sandboxUi } from '@biu/web-sandbox/ui'
const roots = new WeakMap<ShadowRoot, Root>()
const globalDisposers = new WeakMap<ShadowRoot, () => void>()

let cachedThemeKey = ''
let cachedThemeCss = ''
let cachedSourceSheets: CSSStyleSheet[] = []
let cachedAdoptedSheets: CSSStyleSheet[] = []
const adoptedSheetCache = new WeakMap<CSSStyleSheet, { ruleCount: number; copy: CSSStyleSheet }>()
const opaqueSheetCache = new WeakSet<CSSStyleSheet>()

export function hostThemeCss() {
  if (typeof document === 'undefined') return ''
  const rootEl = document.documentElement
  const key = `${rootEl.className}\0${rootEl.dataset.accent ?? ''}\0${rootEl.getAttribute('style') ?? ''}`
  if (key === cachedThemeKey && cachedThemeCss) return cachedThemeCss
  const style = getComputedStyle(rootEl)
  const vars: string[] = []
  for (const name of style) {
    if (name.startsWith('--')) vars.push(`${name}:${style.getPropertyValue(name).trim()}`)
  }
  cachedThemeKey = key
  cachedThemeCss = `:host,:root,html,body{${vars.join(';')};color:inherit;font:inherit;box-sizing:border-box}*,*::before,*::after{box-sizing:inherit}${SANDBOX_PICK_MODE_CSS}`
  return cachedThemeCss
}

/** Light-DOM `html.pick-mode *` does not pierce this shadow. Force the pick cursor inside. */
export const SANDBOX_PICK_MODE_CSS =
  ':host-context(html.pick-mode),:host-context(html.pick-mode) *{cursor:var(--biu-pick-cursor,url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2224%22%20height%3D%2224%22%20viewBox%3D%220%200%2024%2024%22%3E%3Cpath%20fill%3D%22%23fff%22%20d%3D%22M3.2%201.6v19.8l5.3-5.2%203.3%207.9%202.7-1.1-3.3-7.9h7.1z%22%2F%3E%3Cpath%20fill%3D%22%231a54c4%22%20d%3D%22M4.7%204.1v14.3l3.9-3.8%203%207.1%201.3-.5-3-7.2h5.3z%22%2F%3E%3C%2Fsvg%3E") 1 1,pointer)!important;user-select:none!important}' +
  ':host-context(html.dark.pick-mode),:host-context(html.dark.pick-mode) *{cursor:var(--biu-pick-cursor,url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2224%22%20height%3D%2224%22%20viewBox%3D%220%200%2024%2024%22%3E%3Cpath%20fill%3D%22%23fff%22%20d%3D%22M3.2%201.6v19.8l5.3-5.2%203.3%207.9%202.7-1.1-3.3-7.9h7.1z%22%2F%3E%3Cpath%20fill%3D%22%23308dbf%22%20d%3D%22M4.7%204.1v14.3l3.9-3.8%203%207.1%201.3-.5-3-7.2h5.3z%22%2F%3E%3C%2Fsvg%3E") 1 1,pointer)!important}'

export function adoptDocumentStyles(shadow: ShadowRoot) {
  if (typeof document === 'undefined' || typeof CSSStyleSheet === 'undefined') return
  const current = document.styleSheets
  const len = current.length
  let sameList = len === cachedSourceSheets.length
  if (sameList) {
    for (let i = 0; i < len; i += 1) {
      if (current[i] !== cachedSourceSheets[i]) {
        sameList = false
        break
      }
    }
  }
  if (!sameList) {
    const nextSources: CSSStyleSheet[] = []
    const sheets: CSSStyleSheet[] = []
    for (let i = 0; i < len; i += 1) {
      const sheet = current[i]
      if (!sheet) continue
      nextSources.push(sheet)
      if (opaqueSheetCache.has(sheet)) continue
      try {
        const rules = sheet.cssRules
        const ruleCount = rules.length
        const cached = adoptedSheetCache.get(sheet)
        if (cached && cached.ruleCount === ruleCount) {
          sheets.push(cached.copy)
          continue
        }
        const copy = new CSSStyleSheet()
        copy.replaceSync([...rules].map((rule) => rule.cssText).join('\n'))
        adoptedSheetCache.set(sheet, { ruleCount, copy })
        sheets.push(copy)
      } catch {
        /* opaque / cross-origin */
        opaqueSheetCache.add(sheet)
      }
    }
    cachedSourceSheets = nextSources
    cachedAdoptedSheets = sheets
  }
  shadow.adoptedStyleSheets = cachedAdoptedSheets
}

function prepareJsx(source: string) {
  return stripReactImports(source)
    .replace(/export\s+default\s+function\s+([A-Za-z_][\w]*)/g, 'function $1')
    .replace(/export\s+default\s+/g, 'const __Component = ')
}

export type SandboxIO = {
  read: () => Promise<unknown>
  write: (value: unknown) => Promise<void>
  record?: () => { path: string; collection: string; id: string }
  patch?: (values: unknown) => Promise<unknown>
}

function mountJsx(source: string, root: ShadowRoot, io?: SandboxIO) {
  const text = source.trim()
  if (!text) throw new Error('empty source')
  if (hasForbiddenModuleSyntax(text, false)) {
    throw new Error('source cannot import or require modules')
  }
  const stripped = prepareJsx(text)
  if (hasForbiddenModuleSyntax(stripped, true)) {
    throw new Error('source cannot import or require modules')
  }
  const transpiled = transpileJsx(stripped)
  if (hasForbiddenModuleSyntax(transpiled, false)) {
    throw new Error('source cannot import or require modules')
  }
  const factory = new Function(
    'React',
    'css',
    'window',
    'document',
    'globalThis',
    'self',
    'biu',
    'ui',
    `"use strict";
     ${transpiled}
     return (typeof __Component === "function" && __Component) || (typeof App === "function" && App);`,
  )
  let live = true
  const biu = {
    read: () => (live && io ? io.read() : Promise.resolve(null)),
    write: (value: unknown) => (live && io ? io.write(value) : Promise.resolve()),
    record: () => (live && io?.record ? io.record() : { path: '', collection: '', id: '' }),
    patch: (values: unknown) => (live && io?.patch ? io.patch(values) : Promise.reject(new Error('no current record'))),
  }
  ;(root as ShadowRoot & { __sandboxIoLive?: () => void }).__sandboxIoLive = () => {
    live = false
  }
  const preview = root.host instanceof HTMLElement ? root.host : null
  globalDisposers.get(root)?.()
  const globals = sandboxGlobals(preview)
  globalDisposers.set(root, globals.dispose)
  let Component: unknown
  try {
    Component = factory(React, hostThemeCss(), globals.window, globals.document, globals.globalThis, globals.self, biu, sandboxUi)
  } catch (err) {
    globals.dispose()
    globalDisposers.delete(root)
    throw err
  }
  const mount = document.createElement('div')
  mount.setAttribute('data-sandbox-root', '')
  root.append(mount)
  if (typeof Component !== 'function' || !React) return
  const prev = roots.get(root)
  prev?.unmount()
  const reactRoot = createRoot(mount)
  roots.set(root, reactRoot)
  flushSync(() => {
    reactRoot.render(
      React.createElement(RenderBoundary, {
        label: 'page-sandbox',
        children: React.createElement(Component as React.ComponentType<{ css: string }>, { css: hostThemeCss() }),
      }),
    )
  })
}

export function unmountSandbox(root: ShadowRoot | null) {
  if (!root) return
  ;(root as ShadowRoot & { __sandboxIoLive?: () => void }).__sandboxIoLive?.()
  globalDisposers.get(root)?.()
  globalDisposers.delete(root)
  roots.get(root)?.unmount()
  roots.delete(root)
  root.innerHTML = ''
}

export function mountSandbox(root: ShadowRoot, source: string, io?: SandboxIO): SandboxCompileResult {
  const text = String(source ?? '')
  globalDisposers.get(root)?.()
  globalDisposers.delete(root)
  roots.get(root)?.unmount()
  roots.delete(root)
  root.innerHTML = ''
  adoptDocumentStyles(root)
  const theme = document.createElement('style')
  theme.setAttribute('data-sandbox-theme', '')
  theme.textContent = hostThemeCss()
  root.append(theme)
  const pickMode = document.createElement('style')
  pickMode.setAttribute('data-sandbox-pick-mode', '')
  pickMode.textContent = SANDBOX_PICK_MODE_CSS
  root.append(pickMode)
  if (!looksLikeJsx(text)) {
    const mount = document.createElement('div')
    mount.setAttribute('data-sandbox-root', '')
    mount.innerHTML = text
    root.append(mount)
    if (!text.trim()) return { ok: false, error: 'empty source' }
    return { ok: false, error: 'sandbox source must be a React component', mode: 'jsx' }
  }
  mountJsx(text, root, io)
  return { ok: true, mode: 'jsx' }
}

export { compileSandboxSource }
