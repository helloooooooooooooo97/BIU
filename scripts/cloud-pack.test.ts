// @vitest-environment node
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, test } from 'vitest'
import {
  CLOUD_DYNAMIC_DRIVER_SPECIFIERS,
  ESM_CJS_REQUIRE_BANNER,
  configuredEntries,
  packCloud,
  readCloudManifest,
} from './cloud-pack.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => {
        if (err) reject(err)
        else resolvePort(port)
      })
    })
  })
}

test('configuredEntries always includes all @biu/host-drivers-cloud/* dynamic entrypoints for cloud-api and cloud-worker', () => {
  for (const profile of ['cloud-api', 'cloud-worker'] as const) {
    const manifest = readCloudManifest(profile)
    const entries = configuredEntries(manifest, REPO_ROOT)
    const specifiers = new Set(entries.map((e: { specifier: string }) => e.specifier))

    for (const cloudDriver of CLOUD_DYNAMIC_DRIVER_SPECIFIERS) {
      assert.ok(specifiers.has(cloudDriver), `${profile} missing dynamic cloud driver ${cloudDriver}`)
    }

    assert.equal(specifiers.has('@biu/host-lsp'), false, `${profile} must exclude desktop-only @biu/host-lsp`)
    assert.equal(
      specifiers.has('@biu/host-account/desktop-cloud-link'),
      false,
      `${profile} must exclude desktop-only desktop-cloud-link`,
    )
    assert.equal(specifiers.has('@biu/host-http'), profile === 'cloud-api')
  }
})

test(
  'packCloud builds pack-cloud-api and pack-cloud-worker with ESM CJS require shim, bundled workers, and boots packed runtime cleanly',
  { timeout: 60_000 },
  async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'biu-cloud-pack-test-'))
    tempDirs.push(workDir)

    const apiOut = join(workDir, 'pack-cloud-api')
    const workerOut = join(workDir, 'pack-cloud-worker')

    const apiPack = await packCloud('cloud-api', { outDir: apiOut })
    const workerPack = await packCloud('cloud-worker', { outDir: workerOut })

    for (const packed of [apiPack, workerPack]) {
      const indexPath = join(packed.outDir, 'host', 'index.mjs')
      assert.ok(existsSync(indexPath), `expected ${indexPath} to exist`)
      assert.ok(existsSync(join(packed.outDir, 'package.json')))
      assert.ok(existsSync(join(packed.outDir, 'cordis.plugins.json')))

      const bundleCode = readFileSync(indexPath, 'utf8')
      assert.ok(
        bundleCode.startsWith(ESM_CJS_REQUIRE_BANNER),
        'bundled host/index.mjs must include ESM createRequire banner for CJS deps (pg, ioredis, piscina)',
      )
      for (const spec of CLOUD_DYNAMIC_DRIVER_SPECIFIERS) {
        assert.ok(bundleCode.includes(spec), `bundle must register ${spec} in packagedHostModules`)
      }

      // Verify storage worker .mjs files (e.g. sqlite-read-worker.mjs, pg-sync-worker.mjs if present) are bundled into host/
      assert.ok(packed.workerFiles.includes('sqlite-read-worker.mjs'))
      for (const workerFile of packed.workerFiles) {
        assert.ok(existsSync(join(packed.outDir, 'host', workerFile)))
      }
    }

    // 1. Execute the bundled sqlite-read-worker.mjs in a fresh Node subprocess to prove worker execution works from pack-cloud-api/host/
    const sampleDbPath = join(workDir, 'worker-probe.sqlite')
    const workerUrl = pathToFileURL(join(apiOut, 'host', 'sqlite-read-worker.mjs')).href
    const workerOutJson = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          `import { DatabaseSync } from 'node:sqlite'`,
          `const db = new DatabaseSync(${JSON.stringify(sampleDbPath)})`,
          `db.exec('CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (42);')`,
          `db.close()`,
          `const mod = await import(${JSON.stringify(workerUrl)})`,
          `const row = mod.default({ dbPath: ${JSON.stringify(sampleDbPath)}, op: 'get', sql: 'SELECT n FROM t' })`,
          `mod.default({ dbPath: ${JSON.stringify(sampleDbPath)}, op: 'close' })`,
          `process.stdout.write(JSON.stringify(row))`,
        ].join('\n'),
      ],
      { cwd: apiOut, encoding: 'utf8' },
    )
    assert.deepEqual(JSON.parse(workerOutJson), { n: 42 })

    // Link runtime node_modules so packed bundle resolves externalized runtime deps (cordis, ws, yaml, esbuild, mcp sdk)
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(apiOut, 'node_modules'), 'dir')

    // 2. Boot packed cloud-api in standalone mode (embedded SQLite + memory bus + local-fs blob) and verify /healthz
    const standalonePort = await allocateFreePort()
    const standaloneHome = join(workDir, 'standalone-home')
    const standaloneEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PORT: String(standalonePort),
      SHARE_PORT: '0',
      HTTP_HOST: '127.0.0.1',
      BIU_HOME: standaloneHome,
      BIU_CONTAINER_SANDBOX: '1',
    }
    delete standaloneEnv.VITEST
    delete standaloneEnv.BIU_DATABASE_URL
    delete standaloneEnv.DATABASE_URL
    delete standaloneEnv.BIU_REDIS_URL
    delete standaloneEnv.REDIS_URL
    delete standaloneEnv.BIU_S3_BUCKET

    const childStandalone = fork(join(apiOut, 'host', 'index.mjs'), [], {
      cwd: apiOut,
      env: standaloneEnv,
      stdio: 'pipe',
    })
    let standaloneStderr = ''
    childStandalone.stderr?.on('data', (chunk) => {
      standaloneStderr += String(chunk)
    })

    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => {
          rejectReady(new Error(`packed cloud-api standalone boot timed out. stderr=${standaloneStderr}`))
        }, 15_000)
        childStandalone.on('message', (msg: unknown) => {
          if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'biu:host-ready') {
            clearTimeout(timer)
            resolveReady()
          }
        })
        childStandalone.once('exit', (code) => {
          clearTimeout(timer)
          rejectReady(new Error(`packed cloud-api exited early (${code}): ${standaloneStderr}`))
        })
      })

      const res = await fetch(`http://127.0.0.1:${standalonePort}/healthz`)
      assert.equal(res.status, 200)
      const health = (await res.json()) as {
        ok: boolean
        profile: string
        topology: string
        dialect: string
        sql: { dialect: string; ok: boolean }
        realtime: { driver: string; ok: boolean }
        blob: { driver: string }
        agentDispatch: { driver: string }
      }
      assert.equal(health.ok, true)
      assert.equal(health.profile, 'cloud-api')
      assert.equal(health.topology, 'standalone')
      assert.equal(health.dialect, 'sqlite')
      assert.equal(health.sql.dialect, 'sqlite')
      assert.equal(health.sql.ok, true)
      assert.equal(health.realtime.driver, 'memory')
      assert.equal(health.blob.driver, 'local-fs')
      assert.equal(health.agentDispatch.driver, 'in-process')
    } finally {
      if (childStandalone.exitCode === null && childStandalone.signalCode === null) {
        childStandalone.kill('SIGTERM')
        await new Promise((r) => childStandalone.once('exit', r))
      }
    }

    // 3a. Boot packed cloud-api with Redis + S3 env flags against closed local ports to prove dynamic cloud driver
    //     loading from packagedHostModules AND CJS require() inside bundled `ioredis` / `@aws-sdk/client-s3`!
    const closedPort = await allocateFreePort()
    const cloudDriverPort = await allocateFreePort()
    const cloudEnv: NodeJS.ProcessEnv = {
      ...standaloneEnv,
      PORT: String(cloudDriverPort),
      BIU_HOME: join(workDir, 'cloud-drivers-home'),
      REDIS_URL: `redis://127.0.0.1:${closedPort}`,
      BIU_S3_BUCKET: 'test-packed-bucket',
      BIU_S3_ENDPOINT: `http://127.0.0.1:${closedPort}`,
      BIU_S3_ACCESS_KEY_ID: 'minio',
      BIU_S3_SECRET_ACCESS_KEY: 'miniosecret',
      BIU_ASSET_SIGN_SECRET: 'packed-test-asset-secret-32bytes!!',
    }

    const childCloud = fork(join(apiOut, 'host', 'index.mjs'), [], {
      cwd: apiOut,
      env: cloudEnv,
      stdio: 'pipe',
    })
    let cloudStderr = ''
    childCloud.stderr?.on('data', (chunk) => {
      cloudStderr += String(chunk)
    })

    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => {
          rejectReady(new Error(`packed cloud-api Redis/S3 boot timed out. stderr=${cloudStderr}`))
        }, 15_000)
        childCloud.on('message', (msg: unknown) => {
          if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'biu:host-ready') {
            clearTimeout(timer)
            resolveReady()
          }
        })
        childCloud.once('exit', (code) => {
          clearTimeout(timer)
          rejectReady(new Error(`packed cloud-api Redis/S3 exited early (${code}): ${cloudStderr}`))
        })
      })

      assert.equal(cloudStderr.includes('Dynamic require of'), false)
      const res = await fetch(`http://127.0.0.1:${cloudDriverPort}/healthz`)
      const body = (await res.json()) as {
        ok: boolean
        profile: string
        topology: string
        dialect: string
        sql: { dialect: string; ok: boolean }
        realtime: { driver: string; ok: boolean }
        blob: { driver: string }
        agentDispatch: { driver: string }
      }
      assert.equal(body.ok, false) // closed Redis port probed cleanly -> 503
      assert.equal(res.status, 503)
      assert.equal(body.profile, 'cloud-api')
      assert.equal(body.topology, 'cloud-split')
      assert.equal(body.dialect, 'sqlite')
      assert.equal(body.realtime.driver, 'redis')
      assert.equal(body.realtime.ok, false)
      assert.equal(body.blob.driver, 's3')
      assert.equal(body.agentDispatch.driver, 'redis')
    } finally {
      if (childCloud.exitCode === null && childCloud.signalCode === null) {
        childCloud.kill('SIGTERM')
        await new Promise((r) => childCloud.once('exit', r))
      }
    }

    // 3b. Boot packed cloud-api with DATABASE_URL=postgres://... pointing to a closed port to verify
    //     bundled `pg` + `pg-sync-worker.mjs` resolve and execute cleanly (failing closed on ECONNREFUSED
    //     with zero `Dynamic require` or missing worker module errors).
    const pgProbePort = await allocateFreePort()
    const childPgClosed = fork(join(apiOut, 'host', 'index.mjs'), [], {
      cwd: apiOut,
      env: {
        ...standaloneEnv,
        PORT: String(pgProbePort),
        BIU_HOME: join(workDir, 'cloud-pg-closed-home'),
        DATABASE_URL: `postgres://biu:secret@127.0.0.1:${closedPort}/biu`,
      },
      stdio: 'pipe',
    })
    let pgClosedStderr = ''
    childPgClosed.stderr?.on('data', (chunk) => {
      pgClosedStderr += String(chunk)
    })
    try {
      const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
        const timer = setTimeout(() => {
          rejectExit(new Error(`packed cloud-api closed-PG probe timed out. stderr=${pgClosedStderr}`))
        }, 15_000)
        childPgClosed.once('exit', (code) => {
          clearTimeout(timer)
          resolveExit(code)
        })
      })
      assert.notEqual(exitCode, 0)
      assert.equal(pgClosedStderr.includes('Dynamic require of'), false)
      assert.equal(pgClosedStderr.includes('ERR_MODULE_NOT_FOUND'), false)
      assert.match(pgClosedStderr, /ECONNREFUSED|boot failed/i)
    } finally {
      if (childPgClosed.exitCode === null && childPgClosed.signalCode === null) {
        childPgClosed.kill('SIGTERM')
        await new Promise((r) => childPgClosed.once('exit', r))
      }
    }
  },
)
