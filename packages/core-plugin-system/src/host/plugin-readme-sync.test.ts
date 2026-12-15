/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { DATA_DIR_NAME } from '@biu/host-runtime/data-paths'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { readEditorContentAsync, writeEditorContentAsync } from '@biu/host-storage/editor-content'
import { PluginStoreService } from './index.ts'

function stubHub(ctx: Context) {
  ;(ctx as unknown as { hub: unknown }).hub = {
    adopt: async () => {},
    drop: async () => {},
    snapshot: () => ({ plugins: [] }),
  }
}

function sqlitePath(dir: string) {
  return join(dir, DATA_DIR_NAME, 'biu.sqlite')
}

function storeFor(dir: string, driver?: SqliteAsyncDriver) {
  const ctx = new Context()
  stubHub(ctx)
  const sqlDriver = driver ?? new SqliteAsyncDriver({ path: sqlitePath(dir) })
  ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('sqlDriver', sqlDriver)
  const store = new PluginStoreService(ctx, join(dir, '.plugin'), join(dir, 'store.json'), join(dir, '.plugin-dev')).open()
  return { store, sqlDriver }
}

async function writeManifest(dir: string, id: string, readme: string) {
  mkdirSync(dir, { recursive: true })
  await writeFile(
    join(dir, 'manifest.json'),
    `${JSON.stringify({ id, name: id, blurb: 'x', tags: [], author: '', authorUrl: '' }, null, 2)}\n`,
  )
  await writeFile(join(dir, 'README.md'), readme)
}

async function bodyInDb(driver: SqliteAsyncDriver, id: string) {
  return readEditorContentAsync(driver, '/plugins', id)
}

test('empty table + disk README backfills editor_content on read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-readme-fill-'))
  const { store, sqlDriver } = storeFor(dir)
  try {
    await writeManifest(join(dir, '.plugin-dev', 'demo'), 'demo', '# from disk\n')
    assert.equal(await store.readReadme('demo'), '# from disk\n')
    assert.equal(await bodyInDb(sqlDriver, 'demo'), '# from disk\n')
  } finally {
    await sqlDriver.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('empty table prefers sandbox README over packed copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-readme-sandbox-'))
  const { store, sqlDriver } = storeFor(dir)
  try {
    await writeManifest(join(dir, '.plugin-dev', 'demo'), 'demo', '# sandbox\n')
    await writeManifest(join(dir, '.plugin', 'demo'), 'demo', '# packed\n')
    assert.equal(await store.readReadme('demo'), '# sandbox\n')
    assert.equal(await bodyInDb(sqlDriver, 'demo'), '# sandbox\n')
  } finally {
    await sqlDriver.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('empty table reads packed README when sandbox is missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-readme-packed-'))
  const { store, sqlDriver } = storeFor(dir)
  try {
    await writeManifest(join(dir, '.plugin', 'demo'), 'demo', '# packed only\n')
    assert.equal(await store.readReadme('demo'), '# packed only\n')
  } finally {
    await sqlDriver.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('non-empty table wins over different disk files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-readme-table-'))
  const { store, sqlDriver } = storeFor(dir)
  try {
    await writeManifest(join(dir, '.plugin-dev', 'demo'), 'demo', '# disk\n')
    await writeEditorContentAsync(sqlDriver, '/plugins', 'demo', '# table\n')
    assert.equal(await store.readReadme('demo'), '# table\n')
    assert.equal(await readFile(join(dir, '.plugin-dev', 'demo', 'README.md'), 'utf8'), '# disk\n')
  } finally {
    await sqlDriver.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeReadme updates db and sandbox without mutating immutable packed copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-readme-write-both-'))
  const { store, sqlDriver } = storeFor(dir)
  try {
    await writeManifest(join(dir, '.plugin-dev', 'demo'), 'demo', '# old sandbox\n')
    await writeManifest(join(dir, '.plugin', 'demo'), 'demo', '# old packed\n')
    await store.writeReadme('demo', '# next\n')
    assert.equal(await bodyInDb(sqlDriver, 'demo'), '# next\n')
    assert.equal(await store.readReadme('demo'), '# next\n')
    assert.equal(await readFile(join(dir, '.plugin-dev', 'demo', 'README.md'), 'utf8'), '# next\n')
    assert.equal(await readFile(join(dir, '.plugin', 'demo', 'README.md'), 'utf8'), '# old packed\n')
  } finally {
    await sqlDriver.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeReadme without sandbox updates db without mutating immutable packed copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-readme-write-packed-'))
  const { store, sqlDriver } = storeFor(dir)
  try {
    await writeManifest(join(dir, '.plugin', 'demo'), 'demo', '# packed\n')
    await store.writeReadme('demo', '# next packed\n')
    assert.equal(await bodyInDb(sqlDriver, 'demo'), '# next packed\n')
    assert.equal(await store.readReadme('demo'), '# next packed\n')
    assert.equal(await readFile(join(dir, '.plugin', 'demo', 'README.md'), 'utf8'), '# packed\n')
  } finally {
    await sqlDriver.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeReadme with no plugin dirs still writes the table', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-readme-write-db-'))
  const { store, sqlDriver } = storeFor(dir)
  try {
    await store.writeReadme('ghost', '# only db\n')
    assert.equal(await bodyInDb(sqlDriver, 'ghost'), '# only db\n')
  } finally {
    await sqlDriver.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('readReadme still returns disk text when SqlDriverPort cannot open sqlite path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-readme-readonly-'))
  const { store, sqlDriver } = storeFor(dir)
  try {
    await writeManifest(join(dir, '.plugin-dev', 'demo'), 'demo', '# still readable\n')
    await mkdir(join(dir, DATA_DIR_NAME, 'biu.sqlite'), { recursive: true })
    assert.equal(await store.readReadme('demo'), '# still readable\n')
  } finally {
    await sqlDriver.close()
    await rm(dir, { recursive: true, force: true })
  }
})
