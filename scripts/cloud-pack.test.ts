// @vitest-environment node
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, test } from 'vitest'
import {
  CLOUD_DYNAMIC_DRIVER_SPECIFIERS,
  ESM_CJS_REQUIRE_BANNER,
  assertCloudBundleIsolation,
  configuredEntries,
  createCloudForbiddenImportPlugin,
  packCloud,
  readCloudManifest,
} from './cloud-pack.mjs'
import {
  assertDesktopBundleHasNoCloudOrPg,
  configuredHostEntries as configuredDesktopHostEntries,
  createDesktopForbiddenImportPlugin,
} from './electron-pack.mjs'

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

function listAllSqliteFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      found.push(...listAllSqliteFiles(full))
    } else if (ent.name.includes('.sqlite')) {
      found.push(full)
    }
  }
  return found
}

function resolveDockerBin(): string | null {
  const env = { ...process.env, PATH: `${process.env.PATH ?? ''}:/usr/local/bin` }
  try {
    execFileSync('docker', ['info'], { env, stdio: 'ignore', timeout: 5_000 })
    return 'docker'
  } catch {
    return null
  }
}

async function startDisposablePostgres16(): Promise<{ url: string; stop: () => void } | null> {
  const existingUrl = String(process.env.BIU_TEST_PG_URL ?? '').trim()
  if (existingUrl) {
    return { url: existingUrl, stop: () => undefined }
  }
  const docker = resolveDockerBin()
  if (!docker) return null

  const env = { ...process.env, PATH: `${process.env.PATH ?? ''}:/usr/local/bin` }
  const port = await allocateFreePort()
  const containerName = `biu-cloud-pack-pg16-${process.pid}-${Date.now()}`
  try {
    execFileSync(
      docker,
      [
        'run',
        '-d',
        '--rm',
        '--name',
        containerName,
        '-e',
        'POSTGRES_USER=biu',
        '-e',
        'POSTGRES_PASSWORD=biu_pack_secret',
        '-e',
        'POSTGRES_DB=biu',
        '-p',
        `127.0.0.1:${port}:5432`,
        'postgres:16-alpine',
      ],
      { env, stdio: 'pipe', timeout: 20_000 },
    )
  } catch {
    return null
  }

  const stop = () => {
    try {
      execFileSync(docker, ['rm', '-f', containerName], { env, stdio: 'ignore', timeout: 10_000 })
    } catch {
      /* ignore */
    }
  }

  // Wait for PG 16 TCP readiness (`pg_isready -h 127.0.0.1`)
  const deadline = Date.now() + 25_000
  let ready = false
  while (Date.now() < deadline) {
    try {
      execFileSync(docker, ['exec', containerName, 'pg_isready', '-h', '127.0.0.1', '-U', 'biu', '-d', 'biu'], {
        env,
        stdio: 'ignore',
        timeout: 3_000,
      })
      ready = true
      break
    } catch {
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  if (!ready) {
    stop()
    throw new Error('Disposable PostgreSQL 16 container failed to become ready within 25s')
  }

  return {
    url: `postgres://biu:biu_pack_secret@127.0.0.1:${port}/biu`,
    stop,
  }
}

test('assertDesktopBundleHasNoCloudOrPg rejects cloud drivers and PostgreSQL modules in esbuild metafile', () => {
  const cleanDesktopMetafile = {
    inputs: {
      'host/index.ts': { bytes: 100, imports: [] },
      'packages/host-drivers-local/src/host/sqlite-driver-plugin.ts': { bytes: 200, imports: [] },
      'packages/host-drivers-local/src/host/sqlite-async-driver.ts': { bytes: 300, imports: [] },
      'packages/host-drivers-local/src/host/sqlite/sqlite-open.ts': { bytes: 150, imports: [] },
    },
    outputs: {
      'pack-host/host/index.mjs': {
        imports: [{ path: 'cordis', kind: 'import-statement', external: true }],
      },
    },
  }
  const cleanResult = assertDesktopBundleHasNoCloudOrPg(cleanDesktopMetafile)
  assert.equal(cleanResult.checkedInputs, 4)

  const forbiddenInputs = [
    'packages/host-drivers-cloud/src/host/postgres-driver-plugin.ts',
    'packages/host-drivers-cloud/src/host/s3-blob.ts',
    'packages/host-drivers-cloud/src/host/redis-realtime.ts',
    'packages/host-drivers-cloud/src/host/redis-agent-dispatch.ts',
    'node_modules/pg/lib/index.js',
    'packages/host-storage/node_modules/pg/esm/index.mjs',
    'node_modules/ioredis/built/index.js',
    'node_modules/@aws-sdk/client-s3/dist-es/index.js',
    'packages/host-drivers-cloud/src/host/pg-driver.ts',
    'packages/host-drivers-cloud/src/host/pg-schema.ts',
    'packages/host-drivers-cloud/src/host/pg-migrate.ts',
    'packages/host-drivers-cloud/src/host/pg-sql-translate.mjs',
    'packages/host-storage/src/host/pg-driver.ts',
    'packages/host-storage/src/host/pg-schema.ts',
    'packages/host-storage/src/host/pg-migrate.ts',
    'packages/host-storage/src/host/pg-sql-translate.mjs',
    'packages\\host-storage\\src\\host\\pg-driver.ts',
  ]
  for (const badInput of forbiddenInputs) {
    assert.throws(
      () =>
        assertDesktopBundleHasNoCloudOrPg({
          inputs: {
            'host/index.ts': { bytes: 100, imports: [] },
            [badInput]: { bytes: 50, imports: [] },
          },
        }),
      /desktop Electron host bundle must not include cloud drivers or PostgreSQL modules/i,
      `expected desktop isolation check to reject ${badInput}`,
    )
  }

  for (const badExternal of [
    'pg',
    'pg/lib/index.js',
    'ioredis',
    'ioredis/built/index.js',
    '@aws-sdk/client-s3',
    '@biu/host-drivers-cloud',
    '@biu/host-drivers-cloud/postgres',
  ]) {
    assert.throws(
      () =>
        assertDesktopBundleHasNoCloudOrPg({
          inputs: { 'host/index.ts': { bytes: 100, imports: [] } },
          outputs: {
            'pack-host/host/index.mjs': {
              imports: [{ path: badExternal, kind: 'import-statement', external: true }],
            },
          },
        }),
      new RegExp(`external:${badExternal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    )
  }

  assert.throws(() => assertDesktopBundleHasNoCloudOrPg(null), /metafile is missing inputs/i)
})

test('createDesktopForbiddenImportPlugin and createCloudForbiddenImportPlugin hard-fail esbuild on forbidden imports', async () => {
  const { build } = await import('esbuild')

  const forbiddenDesktopSpecs = [
    '@biu/host-drivers-cloud/postgres',
    'pg',
    'ioredis',
    '@aws-sdk/client-s3',
    './packages/host-drivers-cloud/src/host/pg-driver.ts',
    './packages/host-drivers-cloud/src/host/s3-blob.ts',
    './packages/host-drivers-cloud/src/host/redis-realtime.ts',
  ]
  for (const spec of forbiddenDesktopSpecs) {
    await assert.rejects(
      () =>
        build({
          stdin: {
            contents: `import ${JSON.stringify(spec)};`,
            resolveDir: REPO_ROOT,
            sourcefile: 'desktop-probe.ts',
            loader: 'ts',
          },
          bundle: true,
          write: false,
          platform: 'node',
          format: 'esm',
          logLevel: 'silent',
          plugins: [createDesktopForbiddenImportPlugin(REPO_ROOT)],
        }),
      /Desktop Electron build forbidden import/i,
      `expected desktop esbuild plugin to hard-fail on ${spec}`,
    )
  }

  const forbiddenCloudSpecs = [
    'node:sqlite',
    'piscina',
    '@biu/host-drivers-local/sqlite',
    '@biu/host-drivers-local/sqlite-driver',
    '@biu/host-drivers-local/sqlite-read-pool',
    '@biu/host-drivers-local/sqlite-raw',
    '@biu/host-drivers-local/sqlite-migrate',
    '@biu/host-drivers-local/sqlite-shards',
    '@biu/host-drivers-local/sqlite-bridge',
    '@biu/host-storage/sqlite',
    '@biu/host-storage/migrate',
    '@biu/host-storage/shards',
    './packages/host-drivers-local/src/host/sqlite/sqlite-open.ts',
    './packages/host-drivers-local/src/host/sqlite-driver-plugin.ts',
  ]
  for (const spec of forbiddenCloudSpecs) {
    await assert.rejects(
      () =>
        build({
          stdin: {
            contents: `import ${JSON.stringify(spec)};`,
            resolveDir: REPO_ROOT,
            sourcefile: 'cloud-probe.ts',
            loader: 'ts',
          },
          bundle: true,
          write: false,
          platform: 'node',
          format: 'esm',
          logLevel: 'silent',
          plugins: [createCloudForbiddenImportPlugin(REPO_ROOT)],
        }),
      /Cloud build forbidden import/i,
      `expected cloud esbuild plugin to hard-fail on ${spec}`,
    )
  }

  // Valid cloud-monolith fallbacks and dialect-neutral sqlite-bridge must NOT be blocked by createCloudForbiddenImportPlugin
  const allowedCloudResult = await build({
    stdin: {
      contents: [
        `export * from '@biu/host-drivers-local/realtime'`,
        `export * from '@biu/host-drivers-local/blob'`,
        `export * from '@biu/host-drivers-local/agent-dispatch'`,
        `export * from '@biu/host-runtime/sqlite-bridge'`,
      ].join('\n'),
      resolveDir: REPO_ROOT,
      sourcefile: 'cloud-allowed-probe.ts',
      loader: 'ts',
    },
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    external: ['cordis'],
    logLevel: 'silent',
    plugins: [createCloudForbiddenImportPlugin(REPO_ROOT)],
  })
  const allowedInputs = Object.keys(allowedCloudResult.metafile?.inputs ?? {})
  assert.ok(allowedInputs.length > 0)
  assert.deepEqual(
    allowedInputs.filter((p) => p.includes('biu-cloud-sqlite-stub')),
    [],
  )
})

test('assertCloudBundleIsolation rejects virtual SQLite stubs, local SQLite driver, SQLite storage, piscina, node:sqlite, and workers and requires pg-driver in esbuild metafile', () => {
  const cleanCloudMetafile = {
    inputs: {
      'host/index.ts': { bytes: 100, imports: [] },
      'packages/host-drivers-cloud/src/host/postgres-driver-plugin.ts': { bytes: 200, imports: [] },
      'packages/host-drivers-local/src/host/realtime-memory.ts': { bytes: 120, imports: [] },
      'packages/host-drivers-local/src/host/blob-fs.ts': { bytes: 120, imports: [] },
      'packages/host-drivers-cloud/src/host/pg-driver.ts': { bytes: 400, imports: [] },
      'packages/host-drivers-cloud/src/host/pg-sql-translate.mjs': { bytes: 300, imports: [] },
      'packages/host-runtime/src/host/sqlite-bridge.ts': { bytes: 100, imports: [] },
    },
    outputs: {
      'pack-cloud-api/host/index.mjs': {
        imports: [{ path: 'cordis', kind: 'import-statement', external: true }],
      },
    },
  }
  const cleanResult = assertCloudBundleIsolation(cleanCloudMetafile)
  assert.equal(cleanResult.checkedInputs, 7)
  assert.equal(cleanResult.hasPgDriver, true)

  const forbiddenInputs = [
    'biu-cloud-sqlite-stub:host-storage-sqlite',
    'biu-cloud-sqlite-stub:core-fs-sqlite-tx',
    'node:sqlite',
    '@biu/host-drivers-local/sqlite',
    '@biu/host-drivers-local/sqlite-driver',
    '@biu/host-drivers-local/sqlite-read-pool',
    '@biu/host-drivers-local/sqlite-raw',
    '@biu/host-drivers-local/sqlite-migrate',
    '@biu/host-drivers-local/sqlite-shards',
    '@biu/host-drivers-local/sqlite-bridge',
    'packages/host-drivers-local/src/host/sqlite-driver-plugin.ts',
    'packages\\host-drivers-local\\src\\host\\sqlite-driver-plugin.ts',
    'packages/host-drivers-local/src/host/sqlite-async-driver.ts',
    'packages\\host-drivers-local\\src\\host\\sqlite-async-driver.ts',
    'packages/host-drivers-local/src/host/sqlite-read-pool.ts',
    'packages/host-drivers-local/src/host/sqlite-read-worker.mjs',
    'packages/host-drivers-local/src/host/sqlite/sqlite-open.ts',
    'packages/host-drivers-local/src/host/sqlite/bridge.ts',
    'packages/host-storage/src/host/sqlite-async-driver.ts',
    'packages/host-storage/src/host/sqlite-open.ts',
    'packages/host-storage/src/host/sqlite-pool.ts',
    'packages/host-storage/src/host/sqlite-read-pool.ts',
    'packages/host-storage/src/host/sqlite-read-worker.mjs',
    'packages/host-storage/src/host/sqlite-two.ts',
    'packages/host-storage/src/host/sqlite.ts',
    'packages/host-storage/src/host/biu-migrate.ts',
    'packages/host-storage/src/host/biu-schema.ts',
    'packages/host-storage/src/host/events-migrate.ts',
    'packages/host-storage/src/host/workspace-shards.ts',
    'packages/host-storage/src/host/adopt-cas-assets.ts',
    'node_modules/piscina/dist/index.js',
    'packages/host-storage/src/host/pg-sync-worker.mjs',
  ]
  for (const badInput of forbiddenInputs) {
    assert.throws(
      () =>
        assertCloudBundleIsolation({
          inputs: {
            'packages/host-drivers-cloud/src/host/pg-driver.ts': { bytes: 400, imports: [] },
            [badInput]: { bytes: 50, imports: [] },
          },
        }),
      /cloud host bundle must not include local SQLite driver, SQLite storage, piscina, or worker modules/i,
      `expected cloud isolation check to reject ${badInput}`,
    )
  }

  for (const badExternal of [
    'node:sqlite',
    'piscina',
    '@biu/host-storage/sqlite',
    '@biu/host-storage/migrate',
    '@biu/host-storage/shards',
    '@biu/host-drivers-local/sqlite',
    '@biu/host-drivers-local/sqlite-driver',
    '@biu/host-drivers-local/sqlite-read-pool',
    '@biu/host-drivers-local/sqlite-raw',
    '@biu/host-drivers-local/sqlite-migrate',
    '@biu/host-drivers-local/sqlite-shards',
    '@biu/host-drivers-local/sqlite-bridge',
  ]) {
    assert.throws(
      () =>
        assertCloudBundleIsolation({
          inputs: {
            'packages/host-drivers-cloud/src/host/pg-driver.ts': { bytes: 400, imports: [] },
          },
          outputs: {
            'pack-cloud-api/host/index.mjs': {
              imports: [{ path: badExternal, kind: 'import-statement', external: true }],
            },
          },
        }),
      new RegExp(`external:${badExternal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    )
  }

  assert.throws(
    () =>
      assertCloudBundleIsolation({
        inputs: {
          'host/index.ts': { bytes: 100, imports: [] },
        },
      }),
    /must include PostgreSQL driver \(pg-driver\.ts\)/i,
  )

  assert.throws(() => assertCloudBundleIsolation(undefined), /metafile is missing inputs/i)
})

test('configuredEntries enforces physical Cloud/Desktop SQL driver split across cloud-pack and electron-pack', () => {
  for (const profile of ['cloud-api', 'cloud-worker'] as const) {
    const manifest = readCloudManifest(profile)
    const entries = configuredEntries(manifest, REPO_ROOT)
    const specifiers = new Set(entries.map((e: { specifier: string }) => e.specifier))

    for (const cloudDriver of CLOUD_DYNAMIC_DRIVER_SPECIFIERS) {
      assert.ok(specifiers.has(cloudDriver), `${profile} missing dynamic cloud driver ${cloudDriver}`)
    }

    assert.equal(specifiers.has('@biu/host-drivers-cloud/postgres'), true)
    assert.equal(
      specifiers.has('@biu/host-drivers-local/sqlite'),
      false,
      `${profile} must NEVER bundle local desktop SQLite driver`,
    )
    assert.equal(specifiers.has('@biu/host-lsp'), false, `${profile} must exclude desktop-only @biu/host-lsp`)
    assert.equal(
      specifiers.has('@biu/host-account/desktop-cloud-link'),
      false,
      `${profile} must exclude desktop-only desktop-cloud-link`,
    )
    assert.equal(specifiers.has('@biu/host-http'), profile === 'cloud-api')
  }

  // Desktop Electron build must include @biu/host-drivers-local/sqlite and ZERO @biu/host-drivers-cloud packages
  const desktopEntries = configuredDesktopHostEntries('desktop')
  const desktopSpecifiers = new Set(desktopEntries.map((e: { specifier: string }) => e.specifier))
  assert.equal(desktopSpecifiers.has('@biu/host-drivers-local/sqlite'), true)
  for (const spec of desktopSpecifiers) {
    assert.equal(
      spec === '@biu/host-drivers-cloud' || spec.startsWith('@biu/host-drivers-cloud/'),
      false,
      `desktop Electron build must NOT bundle cloud driver: ${spec}`,
    )
  }
})

test(
  'packCloud excludes SQLite/pg-sync workers, fails fast without PostgreSQL, and boots cloud-monolith & cloud-split against real PostgreSQL 16',
  { timeout: 90_000 },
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
        'bundled host/index.mjs must include ESM createRequire banner for CJS deps (pg, ioredis)',
      )
      for (const spec of CLOUD_DYNAMIC_DRIVER_SPECIFIERS) {
        assert.ok(bundleCode.includes(spec), `bundle must register ${spec} in packagedHostModules`)
      }

      // Gate (a): Neither pg-sync-worker.mjs nor sqlite-read-worker.mjs exists in packed cloud artifacts,
      // and esbuild metafile proves pg-driver is bundled without sqlite-driver-plugin / sqlite-read-worker.
      assert.equal(existsSync(join(packed.outDir, 'host', 'pg-sync-worker.mjs')), false)
      assert.equal(existsSync(join(packed.outDir, 'host', 'sqlite-read-worker.mjs')), false)
      assert.equal(packed.workerFiles.includes('pg-sync-worker.mjs'), false)
      assert.equal(packed.workerFiles.includes('sqlite-read-worker.mjs'), false)
      const metaCheck = assertCloudBundleIsolation(packed.metafile)
      assert.equal(metaCheck.hasPgDriver, true)
      assert.ok(metaCheck.checkedInputs > 0)

      // Zero virtual SQLite stubs, zero desktop SQLite modules, zero node:sqlite, zero piscina in bundle graph
      const inputKeys = Object.keys(packed.metafile?.inputs ?? {}).map((p) => p.replace(/\\/g, '/'))
      assert.deepEqual(
        inputKeys.filter((p) => p.includes('biu-cloud-sqlite-stub')),
        [],
        'cloud metafile.inputs must contain ZERO biu-cloud-sqlite-stub entries',
      )
      assert.deepEqual(
        inputKeys.filter((p) => p.includes('node:sqlite') || /(?:^|\/)node_modules\/piscina\//.test(p)),
        [],
        'cloud metafile.inputs must contain ZERO node:sqlite or piscina entries',
      )
      assert.deepEqual(
        inputKeys.filter(
          (p) =>
            /(?:^|\/)sqlite-/.test(p) &&
            !p.endsWith('packages/host-runtime/src/host/sqlite-bridge.ts') &&
            !p.endsWith('packages/core-file-system/src/host/sqlite-tx.ts') &&
            !p.includes('node_modules/undici/lib/cache/sqlite-cache-store.js'),
        ),
        [],
        'cloud metafile.inputs must contain ZERO desktop sqlite-* driver/storage entries',
      )
      const outputImportPaths = Object.values(packed.metafile?.outputs ?? {}).flatMap((out) =>
        Array.isArray(out?.imports) ? out.imports.map((imp: { path?: string }) => String(imp?.path ?? '')) : [],
      )
      assert.deepEqual(
        outputImportPaths.filter((p) => p === 'node:sqlite' || p === 'piscina' || p.startsWith('piscina/')),
        [],
        'cloud bundle outputs must contain ZERO node:sqlite or piscina imports',
      )
    }

    // Link runtime node_modules so packed bundle resolves externalized runtime deps (cordis, ws, yaml, esbuild, mcp sdk)
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(apiOut, 'node_modules'), 'dir')

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SHARE_PORT: '0',
      HTTP_HOST: '127.0.0.1',
      BIU_CONTAINER_SANDBOX: '1',
      BIU_ASSET_SIGN_SECRET: 'packed-test-asset-secret-32bytes!!',
      BIU_SECRET_KEY: 'packed-test-master-secret-32bytes!!',
    }
    delete baseEnv.VITEST
    delete baseEnv.BIU_DATABASE_URL
    delete baseEnv.DATABASE_URL
    delete baseEnv.BIU_REDIS_URL
    delete baseEnv.REDIS_URL
    delete baseEnv.BIU_S3_BUCKET
    delete baseEnv.BIU_DEPLOYMENT_MODE

    // Gate (b): Booting packed cloud-api WITHOUT DATABASE_URL must fail fast with a clear PostgreSQL-required error
    const noPgPort = await allocateFreePort()
    const noPgHome = join(workDir, 'no-pg-home')
    const childNoPg = fork(join(apiOut, 'host', 'index.mjs'), [], {
      cwd: apiOut,
      env: {
        ...baseEnv,
        PORT: String(noPgPort),
        BIU_HOME: noPgHome,
      },
      stdio: 'pipe',
    })
    let noPgStderr = ''
    childNoPg.stderr?.on('data', (chunk) => {
      noPgStderr += String(chunk)
    })
    try {
      const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
        const timer = setTimeout(() => {
          rejectExit(new Error(`packed cloud-api without DATABASE_URL did not fail fast. stderr=${noPgStderr}`))
        }, 15_000)
        childNoPg.once('exit', (code) => {
          clearTimeout(timer)
          resolveExit(code)
        })
      })
      assert.notEqual(exitCode, 0, 'cloud-api without DATABASE_URL must exit non-zero')
      assert.match(noPgStderr, /Cloud deployments require PostgreSQL 16/i)
      assert.deepEqual(listAllSqliteFiles(noPgHome), [], 'must not create any .sqlite files on failed boot')
    } finally {
      if (childNoPg.exitCode === null && childNoPg.signalCode === null) {
        childNoPg.kill('SIGTERM')
        await new Promise((r) => childNoPg.once('exit', r))
      }
    }

    // Closed PG port probe: bundled `pg` resolves cleanly without Dynamic require / ERR_MODULE_NOT_FOUND,
    // and /healthz probes PostgreSQL cleanly (503 with sql.ok = false, dialect = 'postgres').
    const closedPort = await allocateFreePort()
    const pgProbePort = await allocateFreePort()
    const pgClosedHome = join(workDir, 'cloud-pg-closed-home')
    const childPgClosed = fork(join(apiOut, 'host', 'index.mjs'), [], {
      cwd: apiOut,
      env: {
        ...baseEnv,
        PORT: String(pgProbePort),
        BIU_HOME: pgClosedHome,
        DATABASE_URL: `postgres://biu:secret@127.0.0.1:${closedPort}/biu`,
      },
      stdio: 'pipe',
    })
    let pgClosedStderr = ''
    childPgClosed.stderr?.on('data', (chunk) => {
      pgClosedStderr += String(chunk)
    })
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => {
          rejectReady(new Error(`packed cloud-api closed-PG probe timed out. stderr=${pgClosedStderr}`))
        }, 15_000)
        childPgClosed.on('message', (msg: unknown) => {
          if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'biu:host-ready') {
            clearTimeout(timer)
            resolveReady()
          }
        })
        childPgClosed.once('exit', (code) => {
          clearTimeout(timer)
          rejectReady(new Error(`packed cloud-api closed-PG exited early (${code}): ${pgClosedStderr}`))
        })
      })
      assert.equal(pgClosedStderr.includes('Dynamic require of'), false)
      assert.equal(pgClosedStderr.includes('ERR_MODULE_NOT_FOUND'), false)
      const res = await fetch(`http://127.0.0.1:${pgProbePort}/healthz`)
      assert.equal(res.status, 503)
      const body = (await res.json()) as {
        ok: boolean
        dialect: string
        topology: string
        sql: { dialect: string; ok: boolean }
      }
      assert.equal(body.ok, false)
      assert.equal(body.dialect, 'postgres')
      assert.equal(body.topology, 'cloud-monolith')
      assert.equal(body.sql.dialect, 'postgres')
      assert.equal(body.sql.ok, false)
      assert.deepEqual(listAllSqliteFiles(pgClosedHome), [], 'closed-PG probe must create ZERO .sqlite files')
    } finally {
      if (childPgClosed.exitCode === null && childPgClosed.signalCode === null) {
        childPgClosed.kill('SIGTERM')
        await new Promise((r) => childPgClosed.once('exit', r))
      }
    }

    // Gate (c): Boot packed cloud-api against real OrbStack PostgreSQL 16 (cloud-monolith + cloud-split with Redis)
    const pg = await startDisposablePostgres16()
    if (!pg) {
      return
    }
    try {
      // (c1) cloud-monolith: PG 16 + zero Redis/S3 -> dialect: "postgres", topology: "cloud-monolith", 0 .sqlite files
      const monolithPort = await allocateFreePort()
      const monolithHome = join(workDir, 'cloud-monolith-home')
      const childMonolith = fork(join(apiOut, 'host', 'index.mjs'), [], {
        cwd: apiOut,
        env: {
          ...baseEnv,
          PORT: String(monolithPort),
          BIU_HOME: monolithHome,
          DATABASE_URL: pg.url,
        },
        stdio: 'pipe',
      })
      let monolithStderr = ''
      childMonolith.stderr?.on('data', (chunk) => {
        monolithStderr += String(chunk)
      })
      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          const timer = setTimeout(() => {
            rejectReady(new Error(`packed cloud-api cloud-monolith boot timed out. stderr=${monolithStderr}`))
          }, 20_000)
          childMonolith.on('message', (msg: unknown) => {
            if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'biu:host-ready') {
              clearTimeout(timer)
              resolveReady()
            }
          })
          childMonolith.once('exit', (code) => {
            clearTimeout(timer)
            rejectReady(new Error(`packed cloud-api cloud-monolith exited early (${code}): ${monolithStderr}`))
          })
        })

        const res = await fetch(`http://127.0.0.1:${monolithPort}/healthz`)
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
        assert.equal(health.topology, 'cloud-monolith')
        assert.equal(health.dialect, 'postgres')
        assert.equal(health.sql.dialect, 'postgres')
        assert.equal(health.sql.ok, true)
        assert.equal(health.realtime.driver, 'memory')
        assert.equal(health.blob.driver, 'local-fs')
        assert.equal(health.agentDispatch.driver, 'in-process')
        assert.deepEqual(listAllSqliteFiles(monolithHome), [], 'cloud-monolith must create ZERO .sqlite files')
      } finally {
        if (childMonolith.exitCode === null && childMonolith.signalCode === null) {
          childMonolith.kill('SIGTERM')
          await new Promise((r) => childMonolith.once('exit', r))
        }
      }

      // (c2) cloud-split: PG 16 + Redis + S3 flags -> dialect: "postgres", topology: "cloud-split", 0 .sqlite files
      const splitPort = await allocateFreePort()
      const splitHome = join(workDir, 'cloud-split-home')
      const childSplit = fork(join(apiOut, 'host', 'index.mjs'), [], {
        cwd: apiOut,
        env: {
          ...baseEnv,
          PORT: String(splitPort),
          BIU_HOME: splitHome,
          DATABASE_URL: pg.url,
          REDIS_URL: `redis://127.0.0.1:${closedPort}`,
          BIU_S3_BUCKET: 'test-packed-bucket',
          BIU_S3_ENDPOINT: `http://127.0.0.1:${closedPort}`,
          BIU_S3_ACCESS_KEY_ID: 'minio',
          BIU_S3_SECRET_ACCESS_KEY: 'miniosecret',
        },
        stdio: 'pipe',
      })
      let splitStderr = ''
      childSplit.stderr?.on('data', (chunk) => {
        splitStderr += String(chunk)
      })
      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          const timer = setTimeout(() => {
            rejectReady(new Error(`packed cloud-api cloud-split boot timed out. stderr=${splitStderr}`))
          }, 20_000)
          childSplit.on('message', (msg: unknown) => {
            if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'biu:host-ready') {
              clearTimeout(timer)
              resolveReady()
            }
          })
          childSplit.once('exit', (code) => {
            clearTimeout(timer)
            rejectReady(new Error(`packed cloud-api cloud-split exited early (${code}): ${splitStderr}`))
          })
        })

        assert.equal(splitStderr.includes('Dynamic require of'), false)
        const res = await fetch(`http://127.0.0.1:${splitPort}/healthz`)
        assert.equal(res.status, 503) // closed Redis port probed cleanly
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
        assert.equal(body.ok, false)
        assert.equal(body.profile, 'cloud-api')
        assert.equal(body.topology, 'cloud-split')
        assert.equal(body.dialect, 'postgres')
        assert.equal(body.sql.dialect, 'postgres')
        assert.equal(body.sql.ok, true)
        assert.equal(body.realtime.driver, 'redis')
        assert.equal(body.realtime.ok, false)
        assert.equal(body.blob.driver, 's3')
        assert.equal(body.agentDispatch.driver, 'redis')
        assert.deepEqual(listAllSqliteFiles(splitHome), [], 'cloud-split must create ZERO .sqlite files')
      } finally {
        if (childSplit.exitCode === null && childSplit.signalCode === null) {
          childSplit.kill('SIGTERM')
          await new Promise((r) => childSplit.once('exit', r))
        }
      }
    } finally {
      pg.stop()
    }
  },
)
