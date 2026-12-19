/**
 * 回归保护：全站上下滚动条与聊天页同一套细条（web/style.css :root + ::-webkit-scrollbar）。
 * WebKit 固定 10px 轨宽 + Firefox scrollbar-width:thin；.chat-stage 另保 gutter。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../../../..')

const styleCss = () => readFileSync(resolve(root, 'web/style.css'), 'utf8')
const outlineNavCss = () => readFileSync(resolve(root, 'packages/biu-ui/src/outline-nav.css'), 'utf8')

describe('slim custom scrollbars (chat-style, app-wide)', () => {
  it('defines a custom ::-webkit-scrollbar with a fixed narrow width on all elements', () => {
    const css = styleCss()
    expect(css).toMatch(/::-webkit-scrollbar\s*\{[^}]*width:\s*10px/s)
    expect(css).toMatch(/::-webkit-scrollbar-thumb\s*\{/s)
    expect(css).toMatch(/::-webkit-scrollbar-corner\s*\{[^}]*background:\s*transparent/s)
  })

  it('guards :root standard scrollbar properties with @supports not selector(::-webkit-scrollbar) so Chromium 121+/Electron keeps pill ::-webkit-scrollbar', () => {
    const css = styleCss()
    expect(css).toMatch(
      /@supports\s+not\s+selector\(::-webkit-scrollbar\)\s*\{\s*:root\s*\{[^}]*scrollbar-width:\s*thin[^}]*scrollbar-color:/s,
    )
    expect(css).toMatch(/:root\s*\{[^}]*scrollbar-width:\s*thin/s)
    expect(css).toMatch(/:root\s*\{[^}]*scrollbar-color:/s)
    expect(css).not.toMatch(/^\*\s*\{[^}]*scrollbar-width:/m)
  })

  it('does not set unguarded scrollbar-width: thin on .chat-outline-rail outside @supports not selector(::-webkit-scrollbar)', () => {
    const css = outlineNavCss()
    const stripped = css.replace(/@supports\s+not\s+selector\(::-webkit-scrollbar\)\s*\{[\s\S]*?\n\}/g, '')
    expect(stripped).not.toMatch(/scrollbar-width:\s*thin/)
    expect(css).toMatch(
      /@supports\s+not\s+selector\(::-webkit-scrollbar\)\s*\{\s*\.chat-outline-rail\s*\{[^}]*scrollbar-width:\s*thin/s,
    )
  })

  it('keeps scrollbar-gutter stable on .chat-stage so layout does not shift when the bar appears', () => {
    const css = styleCss()
    expect(css).toMatch(/\.chat-stage\s*\{[^}]*scrollbar-gutter:\s*stable/s)
  })
})
