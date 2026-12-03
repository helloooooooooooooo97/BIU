import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { test } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const PACKAGES_DIR = join(REPO_ROOT, 'packages')

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      walkSourceFiles(join(dir, entry.name), out)
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.includes('.test.') &&
      !entry.name.includes('.spec.') &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

function toPosix(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

/**
 * Legacy single-node realtime optimization in host-http (outside Workstream 4 file ownership).
 * Once RealtimeBusPort exposes an explicit capability flag (e.g. `isDistributed`), remove this entry.
 */
const LEGACY_MEMORY_DRIVER_BRANCH_ALLOWLIST = new Set([
  'packages/host-http/src/host/index.ts',
])

/**
 * Temporary allowlist for parallel Workstream 1 (@profile-policy) which migrates
 * packages/host-lsp/src/host/index.ts from isOnlineRuntime() to getRuntimePolicy().allowHostProcess.
 * Remove this entry after Workstream 1 merges.
 */
const PENDING_ONLINE_RUNTIME_ALLOWLIST = new Set([
  'packages/host-lsp/src/host/index.ts',
])

test('abstraction boundary: no driver-name branching (.driver ===/!== local-fs|memory) outside host-drivers-local', () => {
  const localFsRe = /\.driver\s*[!=]==\s*['"]local-fs['"]/
  const memoryRe = /\.driver\s*[!=]==\s*['"]memory['"]/
  const violations: string[] = []

  for (const pkg of readdirSync(PACKAGES_DIR)) {
    if (pkg === 'host-drivers-local') continue
    for (const file of walkSourceFiles(join(PACKAGES_DIR, pkg, 'src'))) {
      const rel = toPosix(relative(REPO_ROOT, file))
      const text = readFileSync(file, 'utf8')
      if (localFsRe.test(text)) {
        violations.push(`${rel} (local-fs driver branch)`)
      }
      if (memoryRe.test(text) && !LEGACY_MEMORY_DRIVER_BRANCH_ALLOWLIST.has(rel)) {
        violations.push(`${rel} (memory driver branch)`)
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found forbidden driver-name branching (program against BlobStorePort / RealtimeBusPort capabilities instead):\n${violations.join('\n')}`,
  )
})

test('abstraction boundary: HTTP route modules must not directly couple to SQLite (node:sqlite / openAndMigrate*)', () => {
  const sqliteCouplingRe = /['"]node:sqlite['"]|\bopenAndMigrateBiu\b|\bopenAndMigrateEvents\b/
  const violations: string[] = []

  const isHttpRouteFile = (filePath: string) => {
    const base = basename(filePath)
    return base.includes('http-routes') || base === 'activations-routes.ts' || base === 'serve.ts'
  }

  for (const pkg of readdirSync(PACKAGES_DIR)) {
    for (const file of walkSourceFiles(join(PACKAGES_DIR, pkg, 'src'))) {
      if (!isHttpRouteFile(file)) continue
      const text = readFileSync(file, 'utf8')
      if (sqliteCouplingRe.test(text)) {
        violations.push(toPosix(relative(REPO_ROOT, file)))
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `HTTP route modules must delegate persistence to dedicated *-store.ts / *-db.ts repositories instead of importing SQLite directly:\n${violations.join('\n')}`,
  )
})

test('abstraction boundary: no isOnlineRuntime or BIU_ONLINE references outside packages/host-plugin-loader/', () => {
  const onlineLeakRe = /\bisOnlineRuntime\b|\bBIU_ONLINE\b/
  const violations: string[] = []

  for (const pkg of readdirSync(PACKAGES_DIR)) {
    if (pkg === 'host-plugin-loader') continue
    for (const file of walkSourceFiles(join(PACKAGES_DIR, pkg, 'src'))) {
      const rel = toPosix(relative(REPO_ROOT, file))
      if (PENDING_ONLINE_RUNTIME_ALLOWLIST.has(rel)) continue
      const text = readFileSync(file, 'utf8')
      if (onlineLeakRe.test(text)) {
        violations.push(rel)
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Packages outside host-plugin-loader must query getRuntimePolicy() instead of referencing isOnlineRuntime / BIU_ONLINE directly:\n${violations.join('\n')}`,
  )
})
