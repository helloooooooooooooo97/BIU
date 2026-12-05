import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'

test('web entry seeds session and channel fetches before plugins load', () => {
  const src = readFileSync(resolve(import.meta.dirname, './main.tsx'), 'utf8')
  assert.match(src, /seedHomeSessionFetches/)
  assert.match(src, /seedChannelFetches/)
  assert.match(src, /if \(!isShareHref\(\)\) \{[\s\S]*seedHomeSessionFetches\(\)[\s\S]*seedChannelFetches\(\)/)
  assert.doesNotMatch(src, /^import \{[^}]*mountShareApp[^}]*\} from '\.\/share-mount\.tsx'/m)
  assert.match(src, /await import\('\.\/share-mount\.tsx'\)/)
})

test('web entry boots without top-level await', () => {
  const src = readFileSync(resolve(import.meta.dirname, './main.tsx'), 'utf8')
  const css = readFileSync(resolve(import.meta.dirname, './style.css'), 'utf8')
  const siteCss = readFileSync(
    resolve(import.meta.dirname, '../packages/web-app-shell/src/web/marketing-site/marketing-site.css'),
    'utf8',
  )
  assert.match(src, /applyStoredTheme/)
  assert.match(src, /不用 top-level await/)
  assert.match(src, /export const webBoot = \(async \(\) =>/)
  assert.doesNotMatch(src, /^for \(const item of webRuntimeLoaders\) \{\n  const mod = await item.load\(\)/m)
  assert.doesNotMatch(src, /const ctx = new Context\(\)\n\s*const ctx = new Context\(\)/)
  assert.match(siteCss, /\.site\s*\{[^}]*height:\s*100(?:vh|dvh);[^}]*overflow-y:\s*auto;/s)
  assert.match(siteCss, /\.site \[data-reveal\]\s*\{[^}]*opacity:\s*0;[^}]*translate3d\(0,\s*42px,\s*0\)/s)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/)
})


test('boots the authentication boundary into #app', async () => {
  document.body.innerHTML = '<div id="app"></div>'
  globalThis.fetch = (async () => new Response(JSON.stringify({
    plugins: [],
    pages: [],
    routes: [],
    events: [],
    services: [],
  }))) as typeof fetch
  await act(async () => {
    const { webBoot } = await import('./main.tsx')
    await webBoot
  })
  assert.match(document.body.innerHTML, /data-testid="auth-gate"/)
  assert.match(document.body.innerHTML, /登录/)
}, 60_000)
