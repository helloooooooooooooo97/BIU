import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSharePluginWebJsAsync, zipSharePluginSourceAsync } from './share-plugin-pack.ts'

test('readSharePluginWebJsAsync prefers packed web.js without requiring the plugin to be running', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'share-web-'))
  try {
    await mkdir(join(cwd, '.plugin', 'page-toc'), { recursive: true })
    await writeFile(join(cwd, '.plugin', 'page-toc', 'web.js'), 'export const name = "page-toc"\n')
    assert.match((await readSharePluginWebJsAsync(cwd, 'page-toc')) ?? '', /page-toc/)
    assert.equal(await readSharePluginWebJsAsync(cwd, 'missing-plugin'), null)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('readSharePluginWebJsAsync respects custom pluginDir, versionsDir fallback, and takedown', async () => {
  const base = await mkdtemp(join(tmpdir(), 'share-web-custom-'))
  try {
    const pluginDir = join(base, 'custom-plugin')
    const sandboxDir = join(base, 'custom-dev')
    const versionsDir = join(base, 'custom-versions')
    await mkdir(join(versionsDir, 'snap-only', 'releases', 'abcdef123456'), { recursive: true })
    await writeFile(
      join(versionsDir, 'snap-only', 'index.json'),
      JSON.stringify({ pluginId: 'snap-only', releases: [{ codeHash: 'abcdef123456' }] }),
    )
    await writeFile(
      join(versionsDir, 'snap-only', 'releases', 'abcdef123456', 'web.js'),
      'export const name = "snap-only"\n',
    )
    const opts = { pluginDir, sandboxDir, versionsDir }
    assert.match((await readSharePluginWebJsAsync(base, 'snap-only', opts)) ?? '', /snap-only/)

    // Takedown blocks both web.js and source zip
    await writeFile(
      join(versionsDir, 'snap-only', 'index.json'),
      JSON.stringify({ pluginId: 'snap-only', releases: [{ codeHash: 'abcdef123456' }], takedown: { active: true } }),
    )
    assert.equal(await readSharePluginWebJsAsync(base, 'snap-only', opts), null)
    assert.equal(await zipSharePluginSourceAsync(base, 'snap-only', opts), null)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('zipSharePluginSourceAsync strips host/ and host.js when includeHost is false', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'share-zip-host-'))
  try {
    await mkdir(join(cwd, '.plugin-dev', 'demo-plug', 'host'), { recursive: true })
    await mkdir(join(cwd, '.plugin-dev', 'demo-plug', 'web'), { recursive: true })
    await writeFile(join(cwd, '.plugin-dev', 'demo-plug', 'host', 'index.ts'), 'export const secret = "HOST_ONLY"\n')
    await writeFile(join(cwd, '.plugin-dev', 'demo-plug', 'web', 'index.tsx'), 'export const name = "demo-plug"\n')
    const zipNoHost = await zipSharePluginSourceAsync(cwd, 'demo-plug', { includeHost: false })
    assert.ok(zipNoHost)
    const text = Buffer.from(zipNoHost).toString('latin1')
    assert.match(text, /web\/index\.tsx/)
    assert.doesNotMatch(text, /host\/index\.ts/)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
