/** @vitest-environment node */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { afterAll, afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import type { BlobStorePort, SqlDriverPort } from '@biu/host-runtime/ports'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { readEditorDocRecordAsync } from '@biu/host-storage/editor-content'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import * as skillsPlugin from './index.ts'
import type { SkillsService } from './index.ts'

function createMemoryS3BlobStore(): BlobStorePort & { objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>()
  return {
    driver: 's3',
    isDistributed: true,
    objects,
    async put(key, data) {
      const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data)
      objects.set(key, buf)
      return { key, size: buf.length, updatedAt: Date.now() }
    },
    async get(key) {
      const buf = objects.get(key)
      return buf ? Buffer.from(buf) : null
    },
    async head(key) {
      const buf = objects.get(key)
      return buf ? { key, size: buf.length, updatedAt: Date.now() } : null
    },
    async delete(key) {
      return objects.delete(key)
    },
    async list(prefix = '') {
      const out: string[] = []
      for (const k of objects.keys()) {
        if (!prefix || k.startsWith(prefix)) out.push(k)
      }
      return out.sort()
    },
    async putCas() {
      throw new Error('not implemented in mock')
    },
    async getCas() {
      return null
    },
    signAssetTicket() {
      return { uid: '', ws: '', exp: 0, sig: '' }
    },
    verifyAssetTicket() {
      return null
    },
    resolveDownloadUrl(name) {
      return `/api/db/file/${name}`
    },
  }
}

const DOCKER_ENV = {
  ...process.env,
  PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin`,
}

function resolveDockerBin(): string | null {
  if (process.env.BIU_SKIP_DOCKER_E2E === '1') return null
  for (const bin of ['/usr/local/bin/docker', 'docker']) {
    try {
      execFileSync(bin, ['info', '--format', '{{.ServerVersion}}'], {
        env: DOCKER_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      })
      return bin
    } catch {
      /* try next */
    }
  }
  return null
}

async function waitForPostgres(pgUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    const pool = new Pool({ connectionString: pgUrl, max: 1, connectionTimeoutMillis: 2_000 })
    try {
      await pool.query('SELECT 1 AS ok')
      await pool.end()
      return
    } catch (err) {
      lastErr = err
      await pool.end().catch(() => undefined)
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  throw new Error(`PostgreSQL did not become ready within ${timeoutMs}ms: ${String(lastErr)}`)
}

async function createSkillsPod(
  sqlDriver: SqlDriverPort,
  blobStore?: BlobStorePort,
): Promise<{ ctx: Context; skills: SkillsService; dispose: () => Promise<void> }> {
  const ctx = new Context()
  ctx.provide('tools')
  ctx.set('tools', { register: () => {} } as never)
  ctx.provide('database')
  ctx.set('database', { register: () => {} } as never)
  ctx.provide('http')
  ctx.set('http', { route: () => {} } as never)
  ctx.provide('sqlDriver')
  ctx.set('sqlDriver', sqlDriver)
  if (blobStore) {
    ctx.provide('blob' as never)
    ctx.set('blob' as never, blobStore as never)
  }
  const fork = ctx.plugin(skillsPlugin)
  await fork
  return { ctx, skills: ctx.get('skills') as unknown as SkillsService, dispose: async () => { await fork.dispose() } }
}

describe('core-skills dual-engine (desktop SQLite + cloud PostgreSQL 16 + BlobStorePort)', () => {
  const tempDirs: string[] = []
  let containerId = ''
  const dockerBin = resolveDockerBin()
  const origEnv = {
    BIU_ONLINE: process.env.BIU_ONLINE,
    BIU_DATA_DIR: process.env.BIU_DATA_DIR,
    BIU_SKILL_ROOT: process.env.BIU_SKILL_ROOT,
    BIU_HOME: process.env.BIU_HOME,
  }

  afterEach(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  afterAll(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    if (containerId && dockerBin) {
      try {
        execFileSync(dockerBin, ['rm', '-f', containerId], { env: DOCKER_ENV, stdio: 'ignore', timeout: 10_000 })
      } catch {
        /* ignore */
      }
      containerId = ''
    }
  })

  test('desktop mode uses SqliteAsyncDriver + local skill directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-skills-desktop-'))
    tempDirs.push(root)
    delete process.env.BIU_ONLINE
    process.env.BIU_HOME = root
    process.env.BIU_DATA_DIR = join(root, '.biu')
    process.env.BIU_SKILL_ROOT = join(root, '.biu', 'skill')

    const driver = new SqliteAsyncDriver({ path: join(root, '.biu', 'biu.sqlite') })
    const { skills, dispose } = await createSkillsPod(driver)
    try {
      const created = await skills.importAsync({
        id: 'desktop-lint',
        files: [
          { path: 'SKILL.md', content: '---\nname: Desktop Lint\ndescription: Run lint checks\n---\nDesktop body' },
          { path: 'scripts/run.sh', content: '#!/bin/sh\necho ok\n' },
        ],
      })
      assert.equal(created.id, 'desktop-lint')
      assert.equal(existsSync(join(root, '.biu', 'skill', 'desktop-lint.md')), true)
      assert.deepEqual(await skills.filesOfAsync('desktop-lint'), ['scripts/run.sh'])
      assert.equal(await skills.fileTextAsync('desktop-lint', 'scripts/run.sh'), '#!/bin/sh\necho ok\n')
      const editorRec = await readEditorDocRecordAsync(driver, '/skills', 'desktop-lint')
      assert.equal(editorRec.body, 'Desktop body')
      await skills.removeAsync('desktop-lint')
      assert.equal((await skills.listAsync()).filter((s) => s.id !== 'biu-orchestrate').length, 0)
    } finally {
      await dispose()
      await driver.close()
    }
  })

  test('cloud/distributed mode fails closed with ZERO local disk writes when BlobStorePort is missing or sync write methods are called', async () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-skills-cloud-failclosed-'))
    tempDirs.push(root)
    process.env.BIU_ONLINE = '1'
    process.env.BIU_HOME = root
    process.env.BIU_DATA_DIR = join(root, '.biu')
    process.env.BIU_SKILL_ROOT = join(root, '.biu', 'skill')

    const sqlDriver = new SqliteAsyncDriver({ path: ':memory:' })
    const podNoBlob = await createSkillsPod(sqlDriver)
    const blob = createMemoryS3BlobStore()
    const podWithBlob = await createSkillsPod(sqlDriver, blob)
    try {
      await runWithRequestWorkspace('ws-failclosed', () =>
        runWithAccount('acc-alice', async () => {
          // Without BlobStorePort in cloud mode: reads return no user skills, writes reject, ZERO local disk writes
          assert.deepEqual((await podNoBlob.skills.listAsync()).filter((s) => s.id !== 'biu-orchestrate'), [])
          assert.equal(await podNoBlob.skills.recordOrNullAsync('any-skill'), null)
          await assert.rejects(
            () => podNoBlob.skills.createAsync({ id: 'no-disk', name: 'No Disk', description: 'fail closed' }),
            /Local filesystem skill storage is forbidden in cloud\/distributed mode/,
          )
          // Even with BlobStorePort mounted, sync write methods reject and never touch local disk
          assert.throws(
            () => podWithBlob.skills.create({ id: 'sync-blocked', name: 'Sync Blocked', description: 'nope' }),
            /Local filesystem skill storage is forbidden in cloud\/distributed mode/,
          )
        }),
      )
      assert.deepEqual(readdirSync(root), [], 'cloud mode must create ZERO files or directories on local disk')
    } finally {
      await podNoBlob.dispose()
      await podWithBlob.dispose()
      await sqlDriver.close()
    }
  })

  test.skipIf(!dockerBin)(
    'cloud mode uses PostgresSqlDriver + BlobStorePort across multiple pods with ZERO local disk writes',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'biu-skills-cloud-pg-'))
      tempDirs.push(root)
      process.env.BIU_ONLINE = '1'
      process.env.BIU_HOME = root
      process.env.BIU_DATA_DIR = join(root, '.biu')
      process.env.BIU_SKILL_ROOT = join(root, '.biu', 'skill')

      containerId = execFileSync(
        dockerBin!,
        [
          'run',
          '-d',
          '--rm',
          '-e',
          'POSTGRES_USER=biu',
          '-e',
          'POSTGRES_PASSWORD=biu',
          '-e',
          'POSTGRES_DB=biu_skills_cloud_test',
          '-p',
          '127.0.0.1::5432',
          'postgres:16-alpine',
        ],
        { env: DOCKER_ENV, encoding: 'utf8', timeout: 20_000 },
      ).trim()
      const portOut = execFileSync(dockerBin!, ['port', containerId, '5432/tcp'], {
        env: DOCKER_ENV,
        encoding: 'utf8',
        timeout: 5_000,
      }).trim()
      const port = Number(/:(\d+)\s*$/.exec(portOut.split(/\r?\n/)[0] ?? '')?.[1] ?? 0)
      const pgUrl = `postgres://biu:biu@127.0.0.1:${port}/biu_skills_cloud_test`
      await waitForPostgres(pgUrl)

      const pgDriver = new PostgresSqlDriver(pgUrl, { max: 6 })
      const blob = createMemoryS3BlobStore()
      const podA = await createSkillsPod(pgDriver, blob)
      const podB = await createSkillsPod(pgDriver, blob)
      try {
        // Pod A imports a skill in ws-cloud-1 as alice
        await runWithRequestWorkspace('ws-cloud-1', () =>
          runWithAccount('acc-alice', async () => {
            const imported = await podA.skills.importAsync({
              id: 'k8s-deploy',
              files: [
                {
                  path: 'SKILL.md',
                  content: '---\nname: K8s Deploy\ndescription: Cloud deploy helper\n---\nCloud instructions v1',
                },
                { path: 'manifests/deploy.yaml', content: 'kind: Deployment\n' },
              ],
            })
            assert.equal(imported.id, 'k8s-deploy')
            await podA.skills.patchAsync('k8s-deploy', { notes: 'Cloud instructions v2 from PG' })
          }),
        )

        // ZERO local disk writes occurred under root!
        assert.deepEqual(readdirSync(root), [], 'cloud mode must not create any local files or directories')
        assert.ok(blob.objects.has('skills/ws-cloud-1/k8s-deploy.md'))
        assert.ok(blob.objects.has('skills/ws-cloud-1/k8s-deploy/manifests/deploy.yaml'))
        assert.ok(blob.objects.has('skills/ws-cloud-1/.user-enabled/acc-alice.json'))

        // Verify PostgreSQL 16 editor_content row holds the updated notes
        const pgDoc = await readEditorDocRecordAsync(pgDriver.forWorkspace('ws-cloud-1'), '/skills', 'k8s-deploy')
        assert.equal(pgDoc.body, 'Cloud instructions v2 from PG')

        // Pod B (separate stateless replica) reads, lists, toggles, and downloads files cleanly
        await runWithRequestWorkspace('ws-cloud-1', () =>
          runWithAccount('acc-alice', async () => {
            const listed = (await podB.skills.listAsync()).filter((s) => s.id !== 'biu-orchestrate')
            assert.equal(listed.length, 1)
            assert.equal(listed[0]!.id, 'k8s-deploy')
            assert.equal(listed[0]!.enabled, true)

            const readRes = await podB.skills.readAsync('k8s-deploy')
            assert.equal(readRes.body, 'Cloud instructions v2 from PG')

            assert.deepEqual(await podB.skills.filesOfAsync('k8s-deploy'), ['manifests/deploy.yaml'])
            assert.equal(await podB.skills.fileTextAsync('k8s-deploy', 'manifests/deploy.yaml'), 'kind: Deployment\n')

            await podB.skills.setEnabledAsync('k8s-deploy', false)
          }),
        )

        // Pod A sees Pod B's toggle immediately via BlobStorePort
        await runWithRequestWorkspace('ws-cloud-1', () =>
          runWithAccount('acc-alice', async () => {
            const rec = await podA.skills.recordOrNullAsync('k8s-deploy')
            assert.equal(rec?.enabled, false)
            await podA.skills.removeAsync('k8s-deploy')
            assert.deepEqual((await podA.skills.listAsync()).filter((s) => s.id !== 'biu-orchestrate'), [])
          }),
        )

        // Editor content row in PG was also deleted
        const afterDel = await readEditorDocRecordAsync(pgDriver.forWorkspace('ws-cloud-1'), '/skills', 'k8s-deploy')
        assert.equal(afterDel.version, 0)
        assert.equal(afterDel.body, '')

        // Still ZERO local disk files
        assert.deepEqual(readdirSync(root), [])
      } finally {
        await podA.dispose()
        await podB.dispose()
        await pgDriver.close()
      }
    },
    60_000,
  )
})
