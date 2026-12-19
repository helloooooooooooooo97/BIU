/**
 * 回归保护：全站上下滚动条与聊天页同一套细条（web/style.css :root + ::-webkit-scrollbar）。
 * WebKit 固定 10px 轨宽 + Firefox scrollbar-width:thin；.chat-stage 另保 gutter。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../../../..')

const styleCss = () => readFileSync(resolve(root, 'web/style.css'), 'utf8')
const sidebarCss = () => readFileSync(resolve(root, 'web/sidebar.css'), 'utf8')

describe('slim custom scrollbars (chat-style, app-wide)', () => {
  it('defines a custom ::-webkit-scrollbar fallback with a fixed narrow width and transparent corner', () => {
    const css = styleCss()
    expect(css).toMatch(/::-webkit-scrollbar\s*\{[^}]*width:\s*10px/s)
    expect(css).toMatch(/::-webkit-scrollbar-thumb\s*\{/s)
    expect(css).toMatch(/::-webkit-scrollbar-corner\s*\{[^}]*background:\s*transparent/s)
  })

  it('keeps standard overlay scrollbars thin & theme-aligned directly on :root without @supports wrapper or universal * selector', () => {
    const css = styleCss()
    expect(css).not.toMatch(/@supports\s+not\s+selector\(::-webkit-scrollbar\)/)
    expect(css).toMatch(/:root\s*\{[^}]*scrollbar-width:\s*thin/s)
    expect(css).toMatch(/:root\s*\{[^}]*scrollbar-color:/s)
    expect(css).not.toMatch(/^\*\s*\{[^}]*scrollbar-width:/m)
  })

  it('completely hides scrollbars on the left navigation sidebar at all widths', () => {
    const css = sidebarCss()
    expect(css).toMatch(/\.app-side-bar\s+\[data-chat-scroll\][^{]*\{[^}]*scrollbar-width:\s*none/s)
    expect(css).toMatch(/\.app-side-bar\s+\[data-chat-scroll\]::-webkit-scrollbar[^{]*\{[^}]*display:\s*none/s)
  })

  it('keeps scrollbar-gutter stable on .chat-stage so layout does not shift when the bar appears', () => {
    const css = styleCss()
    expect(css).toMatch(/\.chat-stage\s*\{[^}]*scrollbar-gutter:\s*stable/s)
  })
})
