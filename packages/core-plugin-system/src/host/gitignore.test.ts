import { test } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../../../../')

function ignored(rel: string) {
  try {
    execFileSync('git', ['check-ignore', '-q', '--no-index', rel], { cwd: root, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

test('compiled js beside package sources is ignored; grok-bot js stays tracked', () => {
  assert.equal(ignored('packages/core-file-system/src/web/browser.js'), true)
  assert.equal(ignored('packages/core-editor/src/web/index.js.map'), true)
  assert.equal(ignored('.plugin-dev/page-excalidraw/web.js'), true)
  assert.equal(ignored('.plugin-dev/page-algorithm/node_modules/foo/index.js'), true)
  assert.equal(ignored('public/grok-bot/src/character.js'), false)
  assert.equal(ignored('.plugin/page-excalidraw/web.js'), true)
  assert.equal(ignored('.plugin-versions/acct-voucher/sources/abc/web/index.tsx'), true)
  assert.equal(ignored('electron/out/main.js'), true)
  assert.equal(ignored('electron/preload.cjs'), false)
})

test('vite dev watcher ignores .plugin, .plugin-dev, and .plugin-versions to prevent reload loops', () => {
  const viteConfig = readFileSync(resolve(root, 'vite.config.ts'), 'utf8')
  assert.match(viteConfig, /\*\*\/\.plugin\/\*\*/)
  assert.match(viteConfig, /\*\*\/\.plugin-dev\/\*\*/)
  assert.match(viteConfig, /\*\*\/\.plugin-versions\/\*\*/)
})
