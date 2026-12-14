#!/usr/bin/env node
/**
 * Local dev/rebuild launcher for cloud-mode BIU host (`host/index.ts`).
 *
 * Cloud mode requires PostgreSQL 16 (`BIU_DATABASE_URL` / `DATABASE_URL`).
 * When neither env var is configured (in shell env or `.env`), this script
 * transparently ensures a persistent local Docker/OrbStack PostgreSQL 16
 * container (`biu-dev-postgres` on `127.0.0.1:54329`) and injects
 * `BIU_DATABASE_URL` before spawning `tsx host/index.ts`.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(__dirname, '..')

const DEFAULT_CONTAINER = 'biu-dev-postgres'
const DEFAULT_IMAGE = 'postgres:16-alpine'
const DEFAULT_PORT = '54329'
const DEFAULT_VOLUME = 'biu_dev_pgdata'
const DEFAULT_USER = 'biu'
const DEFAULT_PASSWORD = 'biu_dev_password'
const DEFAULT_DB = 'biu'

export function parseDotEnv(content) {
  const result = {}
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = line.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    result[key] = value
  }
  return result
}

export function loadMergedEnv(baseEnv = process.env, rootDir = REPO_ROOT) {
  const envPath = join(rootDir, '.env')
  let fileEnv = {}
  if (existsSync(envPath)) {
    try {
      fileEnv = parseDotEnv(readFileSync(envPath, 'utf8'))
    } catch {
      fileEnv = {}
    }
  }
  return { ...fileEnv, ...baseEnv }
}

export function isPostgresUrl(raw) {
  return /^postgres(?:ql)?:\/\//i.test(String(raw ?? '').trim())
}

export function resolveExistingPostgresUrl(env) {
  const biuUrl = String(env.BIU_DATABASE_URL ?? '').trim()
  if (isPostgresUrl(biuUrl)) return biuUrl
  const stdUrl = String(env.DATABASE_URL ?? '').trim()
  if (isPostgresUrl(stdUrl)) return stdUrl
  return ''
}

export function isDesktopEnv(env) {
  const profile = String(env.BIU_PROFILE ?? '').trim().toLowerCase()
  if (profile === 'desktop') return true
  if (String(env.BIU_ONLINE ?? '').trim() === '0') return true
  return false
}

export function resolveDockerBinary(
  env = process.env,
  { exists = existsSync, execSyncFn = execFileSync } = {},
) {
  const explicit = String(env.BIU_DOCKER_BIN ?? '').trim()
  if (explicit) return explicit

  const candidates = ['docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/usr/bin/docker']
  for (const bin of candidates) {
    if (bin.startsWith('/') && !exists(bin)) continue
    try {
      execSyncFn(bin, ['info', '--format', '{{.ServerVersion}}'], {
        stdio: 'pipe',
        timeout: 5000,
      })
      return bin
    } catch {
      /* try next candidate */
    }
  }
  return ''
}

export function resolveDevPgConfig(env = process.env) {
  const container = String(env.BIU_DEV_PG_CONTAINER ?? '').trim() || DEFAULT_CONTAINER
  const image = String(env.BIU_DEV_PG_IMAGE ?? '').trim() || DEFAULT_IMAGE
  const port = String(env.BIU_DEV_PG_PORT ?? '').trim() || DEFAULT_PORT
  const volume = String(env.BIU_DEV_PG_VOLUME ?? '').trim() || DEFAULT_VOLUME
  const user = String(env.BIU_DEV_PG_USER ?? '').trim() || DEFAULT_USER
  const password = String(env.BIU_DEV_PG_PASSWORD ?? '').trim() || DEFAULT_PASSWORD
  const db = String(env.BIU_DEV_PG_DB ?? '').trim() || DEFAULT_DB
  const url = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${encodeURIComponent(db)}`
  return { container, image, port, volume, user, password, db, url }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function ensureLocalDevPostgres(
  env = process.env,
  {
    execSyncFn = execFileSync,
    resolveDocker = resolveDockerBinary,
    sleepFn = sleepSync,
    log = console.error,
    readyTimeoutMs = 30_000,
  } = {},
) {
  const existing = resolveExistingPostgresUrl(env)
  if (existing) {
    return { url: existing, autoStarted: false }
  }
  if (isDesktopEnv(env)) {
    return { url: '', autoStarted: false }
  }

  const dockerBin = resolveDocker(env)
  if (!dockerBin) {
    throw new Error(
      'Cloud mode requires PostgreSQL 16, and no running Docker/OrbStack daemon was detected to auto-start a local dev PostgreSQL container.\n' +
        'Fix with either:\n' +
        '  1) Start OrbStack / Docker Desktop and re-run (auto-provisions local PostgreSQL 16 on 127.0.0.1:54329), OR\n' +
        '  2) Set BIU_DATABASE_URL=postgresql://user:pass@host:5432/biu in .env, OR\n' +
        '  3) Run local SQLite desktop mode via `npm run start:desktop`.',
    )
  }

  const cfg = resolveDevPgConfig(env)
  let state = 'missing'
  try {
    const out = String(
      execSyncFn(dockerBin, ['inspect', '-f', '{{.State.Running}}', cfg.container], {
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 5000,
      }),
    ).trim()
    state = out === 'true' ? 'running' : 'stopped'
  } catch {
    state = 'missing'
  }

  if (state === 'stopped') {
    log(`[biu] starting local dev PostgreSQL container "${cfg.container}" on 127.0.0.1:${cfg.port}...`)
    execSyncFn(dockerBin, ['start', cfg.container], { stdio: 'pipe', timeout: 15_000 })
  } else if (state === 'missing') {
    log(`[biu] creating local dev PostgreSQL 16 container "${cfg.container}" on 127.0.0.1:${cfg.port}...`)
    execSyncFn(
      dockerBin,
      [
        'run',
        '-d',
        '--name',
        cfg.container,
        '--restart',
        'unless-stopped',
        '-e',
        `POSTGRES_USER=${cfg.user}`,
        '-e',
        `POSTGRES_PASSWORD=${cfg.password}`,
        '-e',
        `POSTGRES_DB=${cfg.db}`,
        '-p',
        `127.0.0.1:${cfg.port}:5432`,
        '-v',
        `${cfg.volume}:/var/lib/postgresql/data`,
        cfg.image,
      ],
      { stdio: 'pipe', timeout: 60_000 },
    )
  }

  const deadline = Date.now() + readyTimeoutMs
  let ready = false
  while (Date.now() < deadline) {
    try {
      execSyncFn(
        dockerBin,
        ['exec', cfg.container, 'pg_isready', '-h', '127.0.0.1', '-p', '5432', '-U', cfg.user, '-d', cfg.db],
        { stdio: 'pipe', timeout: 3000 },
      )
      ready = true
      break
    } catch {
      sleepFn(250)
    }
  }
  if (!ready) {
    throw new Error(
      `Local dev PostgreSQL container "${cfg.container}" did not become ready on 127.0.0.1:${cfg.port} within ${readyTimeoutMs}ms.`,
    )
  }

  log(`[biu] local dev PostgreSQL 16 ready (container=${cfg.container}, 127.0.0.1:${cfg.port}/${cfg.db})`)
  return { url: cfg.url, autoStarted: true }
}

export function withPreserveSymlinks(nodeOptions = '') {
  const clean = String(nodeOptions ?? '').trim()
  if (/(?:^|\s)--preserve-symlinks(?:\s|$)/.test(clean)) return clean
  return clean ? `${clean} --preserve-symlinks` : '--preserve-symlinks'
}

export function resolveTsxBin(rootDir = REPO_ROOT, exists = existsSync) {
  const localBin = join(rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx')
  return exists(localBin) ? localBin : 'tsx'
}

function main() {
  const mergedEnv = loadMergedEnv(process.env, REPO_ROOT)
  let pgUrl = ''
  try {
    const res = ensureLocalDevPostgres(mergedEnv)
    pgUrl = res.url
  } catch (error) {
    console.error(`[biu] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }

  const childEnv = {
    ...process.env,
    NODE_OPTIONS: withPreserveSymlinks(process.env.NODE_OPTIONS),
  }
  if (pgUrl && !resolveExistingPostgresUrl(process.env)) {
    childEnv.BIU_DATABASE_URL = pgUrl
  }

  const tsxBin = resolveTsxBin(REPO_ROOT)
  const child = spawn(tsxBin, ['host/index.ts', ...process.argv.slice(2)], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: 'inherit',
  })

  const forward = (signal) => {
    if (!child.killed) {
      try {
        child.kill(signal)
      } catch {
        /* ignore */
      }
    }
  }
  process.on('SIGINT', () => forward('SIGINT'))
  process.on('SIGTERM', () => forward('SIGTERM'))

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 0)
  })
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  main()
}
