import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSharePluginWebJs, zipSharePluginSource } from './share-plugin-pack.ts'

test('readSharePluginWebJs prefers packed web.js without requiring the plugin to be running', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'share-web-'))
  mkdirSync(join(cwd, '.plugin', 'page-toc'), { recursive: true })
  writeFileSync(join(cwd, '.plugin', 'page-toc', 'web.js'), 'export const name = "page-toc"\n')
  assert.match(readSharePluginWebJs(cwd, 'page-toc') ?? '', /page-toc/)
  assert.equal(readSharePluginWebJs(cwd, 'missing-plugin'), null)
})

test('readSharePluginWebJs respects custom pluginDir, versionsDir fallback, and takedown', () => {
  const base = mkdtempSync(join(tmpdir(), 'share-web-custom-'))
  const pluginDir = join(base, 'custom-plugin')
  const sandboxDir = join(base, 'custom-dev')
  const versionsDir = join(base, 'custom-versions')
  mkdirSync(join(versionsDir, 'snap-only', 'releases', 'abcdef123456'), { recursive: true })
  writeFileSync(
    join(versionsDir, 'snap-only', 'index.json'),
    JSON.stringify({ pluginId: 'snap-only', releases: [{ codeHash: 'abcdef123456' }] }),
  )
  writeFileSync(
    join(versionsDir, 'snap-only', 'releases', 'abcdef123456', 'web.js'),
    'export const name = "snap-only"\n',
  )
  const opts = { pluginDir, sandboxDir, versionsDir }
  assert.match(readSharePluginWebJs(base, 'snap-only', opts) ?? '', /snap-only/)

  // Takedown blocks both web.js and source zip
  writeFileSync(
    join(versionsDir, 'snap-only', 'index.json'),
    JSON.stringify({ pluginId: 'snap-only', releases: [{ codeHash: 'abcdef123456' }], takedown: { active: true } }),
  )
  assert.equal(readSharePluginWebJs(base, 'snap-only', opts), null)
  assert.equal(zipSharePluginSource(base, 'snap-only', opts), null)
})

test('zipSharePluginSource strips host/ and host.js when includeHost is false', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'share-zip-host-'))
  mkdirSync(join(cwd, '.plugin-dev', 'demo-plug', 'host'), { recursive: true })
  mkdirSync(join(cwd, '.plugin-dev', 'demo-plug', 'web'), { recursive: true })
  writeFileSync(join(cwd, '.plugin-dev', 'demo-plug', 'host', 'index.ts'), 'export const secret = "HOST_ONLY"\n')
  writeFileSync(join(cwd, '.plugin-dev', 'demo-plug', 'web', 'index.tsx'), 'export const name = "demo-plug"\n')
  const zipNoHost = zipSharePluginSource(cwd, 'demo-plug', { includeHost: false })
  assert.ok(zipNoHost)
  const text = Buffer.from(zipNoHost).toString('latin1')
  assert.match(text, /web\/index\.tsx/)
  assert.doesNotMatch(text, /host\/index\.ts/)
})
