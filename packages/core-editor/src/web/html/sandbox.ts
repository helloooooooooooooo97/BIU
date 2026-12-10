import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RenderBoundary } from '@biu/biu-ui/render-boundary'
import { compileHtmlSource, compileJsxSource, looksLikeJsx, transpileJsx } from '@biu/web-sandbox/html-compile'

const roots = new WeakMap<ShadowRoot, Root>()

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
  cachedThemeCss = `:host,:root,html,body{${vars.join(';')};color:inherit;font:inherit;box-sizing:border-box}*,*::before,*::after{box-sizing:inherit}`
  return cachedThemeCss
}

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

/**
 * 完整独立 HTML 文档放进 ShadowRoot 后，`:root` 与 `html`/`body` 选择器在 div.innerHTML 下不会命中，
 * 将它们映射为 `:host` 与 `[data-html-sandbox-body]`，既保留文档原样变量与背景，又不污染宿主页面。
 */
export function scopeShadowDocumentCss(css: string) {
  return css
    .replace(/(^|[\s,}])(?::root)(?=[\s,{:.#[>+~])/g, '$1:host')
    .replace(/(^|[\s,}])(?:html|body)(?=[\s,{:.#[>+~])/gi, '$1[data-html-sandbox-body]')
}

/** 判断 HTML 是否包含文档级样式或完整文档壳（需走 Shadow DOM 隔离，避免 `<style>` 污染宿主页面）。 */
export function htmlNeedsShadowIsolation(html: string) {
  const trimmed = String(html ?? '').trim()
  if (!trimmed) return false
  return /<style\b/i.test(trimmed) || /^<!DOCTYPE\b/i.test(trimmed) || /<html[\s>]/i.test(trimmed) || /<head[\s>]/i.test(trimmed)
}

function shadowDocument(root: ShadowRoot) {
  const body = () => (root.querySelector('[data-html-sandbox-body]') as HTMLElement | null) ?? root
  return {
    documentElement: root,
    get body() {
      return body()
    },
    head: root,
    getElementById: (id: string) => root.getElementById(id),
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    createElement: (tag: string) => document.createElement(tag),
    createTextNode: (text: string) => document.createTextNode(text),
    createDocumentFragment: () => document.createDocumentFragment(),
  }
}

function runScript(body: string, root: ShadowRoot) {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const factory = new Function('React', 'root', 'document', 'css', `"use strict";\n${body}`)
  factory(React, root, shadowDocument(root), hostThemeCss())
}

function prepareJsx(source: string) {
  return source
    .replace(/^\s*import\s+[\s\S]*?from\s+['"]react['"]\s*;?\s*$/gim, '')
    .replace(/^\s*import\s+React\s*;?\s*$/gim, '')
    .replace(/export\s+default\s+function\s+([A-Za-z_][\w]*)/g, 'function $1')
    .replace(/export\s+default\s+/g, 'const __Component = ')
}

function mountJsx(source: string, root: ShadowRoot) {
  const compiled = compileJsxSource(source)
  if (!compiled.ok) throw new Error(compiled.error)
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const factory = new Function(
    'React',
    'css',
    `"use strict";
     ${transpileJsx(prepareJsx(source))}
     return (typeof __Component === "function" && __Component) || (typeof App === "function" && App);`,
  )
  const Component = factory(React, hostThemeCss())
  const mount = document.createElement('div')
  mount.setAttribute('data-html-react-root', '')
  root.append(mount)
  if (typeof Component !== 'function') return
  const prev = roots.get(root)
  prev?.unmount()
  const reactRoot = createRoot(mount)
  roots.set(root, reactRoot)
  reactRoot.render(
    React.createElement(RenderBoundary, {
      label: 'html-sandbox',
      children: React.createElement(Component as React.ComponentType<{ css: string }>, { css: hostThemeCss() }),
    }),
  )
}

export function unmountHtmlSandbox(root: ShadowRoot | null) {
  if (!root) return
  roots.get(root)?.unmount()
  roots.delete(root)
  root.innerHTML = ''
}

export function mountHtmlSandbox(root: ShadowRoot, source: string, opts: { live: boolean }) {
  const html = String(source ?? '')
  roots.get(root)?.unmount()
  roots.delete(root)
  root.innerHTML = ''
  adoptDocumentStyles(root)
  const theme = document.createElement('style')
  theme.textContent = hostThemeCss()
  root.append(theme)
  if (opts.live && looksLikeJsx(html)) {
    mountJsx(html, root)
    return { ok: true as const, mode: 'jsx' as const }
  }
  const box = document.createElement('div')
  box.setAttribute('data-html-sandbox-body', '')
  box.style.minHeight = '100%'
  box.innerHTML = html
  for (const styleEl of [...box.querySelectorAll('style')]) {
    styleEl.textContent = scopeShadowDocumentCss(styleEl.textContent ?? '')
  }
  if (!opts.live) {
    for (const node of [...box.querySelectorAll('script')]) node.remove()
    root.append(box)
    return compileHtmlSource(html)
  }
  const scripts = [...box.querySelectorAll('script')]
  for (const node of scripts) node.remove()
  root.append(box)
  for (const node of scripts) {
    if (node.getAttribute('src')) continue
    const type = node.getAttribute('type') ?? ''
    const body = node.textContent ?? ''
    if (type && /jsx|tsx|react/i.test(type)) mountJsx(body, root)
    else runScript(body, root)
  }
  return compileHtmlSource(html)
}

export { compileHtmlSource }
