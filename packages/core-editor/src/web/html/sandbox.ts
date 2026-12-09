import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { compileHtmlSource, compileJsxSource, looksLikeJsx, transpileJsx } from '@biu/web-sandbox/html-compile'

const roots = new WeakMap<ShadowRoot, Root>()

export function hostThemeCss() {
  if (typeof document === 'undefined') return ''
  const style = getComputedStyle(document.documentElement)
  const vars: string[] = []
  for (const name of style) {
    if (name.startsWith('--')) vars.push(`${name}:${style.getPropertyValue(name).trim()}`)
  }
  return `:host,:root,html,body{${vars.join(';')};color:inherit;font:inherit;box-sizing:border-box}*,*::before,*::after{box-sizing:inherit}`
}

export function adoptDocumentStyles(shadow: ShadowRoot) {
  if (typeof document === 'undefined' || typeof CSSStyleSheet === 'undefined') return
  const sheets: CSSStyleSheet[] = []
  for (const sheet of document.styleSheets) {
    try {
      const copy = new CSSStyleSheet()
      copy.replaceSync([...sheet.cssRules].map((rule) => rule.cssText).join('\n'))
      sheets.push(copy)
    } catch {
      /* opaque / cross-origin */
    }
  }
  shadow.adoptedStyleSheets = sheets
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
  reactRoot.render(React.createElement(Component, { css: hostThemeCss() }))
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
    return compileHtmlSource(html)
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
