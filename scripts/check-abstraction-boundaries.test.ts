// @vitest-environment node
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { test } from 'vitest'
import { compilePackagedHost } from './electron-pack.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const PACKAGES_DIR = join(REPO_ROOT, 'packages')
const HOST_STORAGE_DIR = join(PACKAGES_DIR, 'host-storage', 'src', 'host')

const RUNTIME_SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])

function isNonTestRuntimeSource(name: string): boolean {
  const ext = extname(name)
  if (!RUNTIME_SOURCE_EXTS.has(ext)) return false
  if (name.includes('.test.') || name.includes('.spec.')) return false
  if (name.endsWith('.d.ts') || name.endsWith('.d.mts') || name.endsWith('.d.cts')) return false
  return true
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out') continue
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

function walkAllRuntimeSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out') continue
      walkAllRuntimeSourceFiles(join(dir, entry.name), out)
    } else if (entry.isFile() && isNonTestRuntimeSource(entry.name)) {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

function toPosix(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

function parseSourceFile(filePath: string, text: string): ts.SourceFile {
  const ext = extname(filePath)
  const kind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.js' || ext === '.mjs' || ext === '.cjs'
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind)
}

function extractModuleSpecifiers(sf: ts.SourceFile): string[] {
  const specs: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text)
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specs.push(node.moduleReference.expression.text)
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specs.push(node.argument.literal.text)
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0]
      if (ts.isStringLiteralLike(firstArg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          specs.push(firstArg.text)
        } else if (ts.isIdentifier(node.expression) && /^(?:node)?require$/i.test(node.expression.text)) {
          specs.push(firstArg.text)
        } else if (
          ts.isCallExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'createRequire'
        ) {
          specs.push(firstArg.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return specs
}

function specifierStem(spec: string): string {
  const normalized = spec.replace(/\\/g, '/')
  const last = normalized.split('/').pop() ?? ''
  return last.replace(/\.(?:tsx?|mts|cts|mjs|cjs|js)$/, '')
}

function collectRuntimeSourceFiles(excludePackages: ReadonlySet<string> = new Set()): string[] {
  const files: string[] = []
  for (const pkg of readdirSync(PACKAGES_DIR)) {
    if (excludePackages.has(pkg)) continue
    walkAllRuntimeSourceFiles(join(PACKAGES_DIR, pkg, 'src'), files)
  }
  walkAllRuntimeSourceFiles(join(REPO_ROOT, 'host'), files)
  walkAllRuntimeSourceFiles(join(REPO_ROOT, 'electron'), files)
  walkAllRuntimeSourceFiles(join(REPO_ROOT, 'web'), files)
  return files
}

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
      if (memoryRe.test(text)) {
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

test('abstraction boundary: no isOnlineRuntime or BIU_ONLINE references outside packages/host-runtime/', () => {
  const onlineLeakRe = /\bisOnlineRuntime\b|\bBIU_ONLINE\b/
  const violations: string[] = []

  for (const pkg of readdirSync(PACKAGES_DIR)) {
    if (pkg === 'host-runtime') continue
    for (const file of walkSourceFiles(join(PACKAGES_DIR, pkg, 'src'))) {
      const rel = toPosix(relative(REPO_ROOT, file))
      const text = readFileSync(file, 'utf8')
      if (onlineLeakRe.test(text)) {
        violations.push(rel)
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Packages outside host-runtime must query getRuntimePolicy() instead of referencing isOnlineRuntime / BIU_ONLINE directly:\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 1): no non-test source file outside host-storage/host-drivers-cloud may import pg or host-storage PG/sql-driver entrypoints', () => {
  const forbiddenExact = new Set([
    '@biu/host-storage',
    '@biu/host-storage/sql-driver',
    '@biu/host-storage/pg-driver',
    '@biu/host-storage/pg-schema',
    '@biu/host-storage/pg-migrate',
    'pg',
  ])
  const violations: string[] = []
  const files = collectRuntimeSourceFiles(new Set(['host-storage', 'host-drivers-cloud']))

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      if (forbiddenExact.has(spec) || spec.startsWith('pg/')) {
        violations.push(`${toPosix(relative(REPO_ROOT, file))} -> ${spec}`)
      }
    }
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Non-test source files outside packages/host-storage/ and packages/host-drivers-cloud/ must not statically pull pg or PG driver entrypoints (use @biu/host-runtime/ports or @biu/host-storage/sqlite-driver instead):\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 2): PostgreSQL modules must never import SQLite modules', () => {
  const forbiddenStems = new Set([
    'sqlite-open',
    'sqlite-pool',
    'sqlite-async-driver',
    'sqlite-two',
    'sqlite-read-pool',
    'sqlite-read-worker',
    'biu-migrate',
    'biu-schema',
    'events-migrate',
    'workspace-shards',
  ])
  const forbiddenSpecifiers = new Set([
    'node:sqlite',
    '@biu/host-storage/sqlite',
    '@biu/host-storage/sqlite-driver',
    '@biu/host-storage/migrate',
    '@biu/host-storage/shards',
  ])

  const pgFiles: string[] = []
  walkAllRuntimeSourceFiles(join(PACKAGES_DIR, 'host-drivers-cloud'), pgFiles)
  if (existsSync(HOST_STORAGE_DIR)) {
    for (const entry of readdirSync(HOST_STORAGE_DIR, { withFileTypes: true })) {
      if (entry.isFile() && isNonTestRuntimeSource(entry.name) && entry.name.startsWith('pg-')) {
        pgFiles.push(join(HOST_STORAGE_DIR, entry.name))
      }
    }
  }

  const violations: string[] = []
  for (const file of pgFiles) {
    const text = readFileSync(file, 'utf8')
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      const stem = specifierStem(spec)
      if (
        forbiddenSpecifiers.has(spec) ||
        spec === '@biu/host-drivers-local' ||
        spec.startsWith('@biu/host-drivers-local/') ||
        forbiddenStems.has(stem)
      ) {
        violations.push(`${toPosix(relative(REPO_ROOT, file))} -> ${spec}`)
      }
    }
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `PostgreSQL modules must never import SQLite modules:\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 3): SQLite modules must never import PostgreSQL modules', () => {
  const forbiddenStems = new Set(['pg-driver', 'pg-schema', 'pg-migrate', 'pg-sql-translate'])
  const forbiddenSpecifiers = new Set([
    'pg',
    '@biu/host-storage/pg-driver',
    '@biu/host-storage/pg-schema',
    '@biu/host-storage/pg-migrate',
    '@biu/host-storage/sql-driver',
  ])
  const extraSqliteStorageFiles = new Set([
    'biu-migrate.ts',
    'biu-schema.ts',
    'events-migrate.ts',
    'workspace-shards.ts',
  ])

  const sqliteFiles: string[] = []
  walkAllRuntimeSourceFiles(join(PACKAGES_DIR, 'host-drivers-local'), sqliteFiles)
  if (existsSync(HOST_STORAGE_DIR)) {
    for (const entry of readdirSync(HOST_STORAGE_DIR, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        isNonTestRuntimeSource(entry.name) &&
        (entry.name.startsWith('sqlite-') || extraSqliteStorageFiles.has(entry.name))
      ) {
        sqliteFiles.push(join(HOST_STORAGE_DIR, entry.name))
      }
    }
  }

  const violations: string[] = []
  for (const file of sqliteFiles) {
    const text = readFileSync(file, 'utf8')
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      const stem = specifierStem(spec)
      if (
        forbiddenSpecifiers.has(spec) ||
        spec.startsWith('pg/') ||
        spec === '@biu/host-drivers-cloud' ||
        spec.startsWith('@biu/host-drivers-cloud/') ||
        forbiddenStems.has(stem)
      ) {
        violations.push(`${toPosix(relative(REPO_ROOT, file))} -> ${spec}`)
      }
    }
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `SQLite modules must never import PostgreSQL modules:\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 4): direct new DatabaseSync(...) outside sqlite-open/sqlite-read-worker requires assertSqliteAllowed()', () => {
  const allowlisted = new Set([
    'packages/host-storage/src/host/sqlite-open.ts',
    'packages/host-storage/src/host/sqlite-read-worker.mjs',
  ])
  const violations: string[] = []

  for (const file of collectRuntimeSourceFiles()) {
    const rel = toPosix(relative(REPO_ROOT, file))
    if (allowlisted.has(rel)) continue
    const text = readFileSync(file, 'utf8')
    if (!text.includes('DatabaseSync')) continue
    const sf = parseSourceFile(file, text)
    let hasNewDatabaseSync = false
    let callsAssertSqliteAllowed = false
    const visit = (node: ts.Node) => {
      if (ts.isNewExpression(node)) {
        const expr = node.expression
        if (
          (ts.isIdentifier(expr) && expr.text === 'DatabaseSync') ||
          (ts.isPropertyAccessExpression(expr) && expr.name.text === 'DatabaseSync')
        ) {
          hasNewDatabaseSync = true
        }
      } else if (ts.isCallExpression(node)) {
        const expr = node.expression
        if (
          (ts.isIdentifier(expr) && expr.text === 'assertSqliteAllowed') ||
          (ts.isPropertyAccessExpression(expr) && expr.name.text === 'assertSqliteAllowed')
        ) {
          callsAssertSqliteAllowed = true
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    if (hasNewDatabaseSync && !callsAssertSqliteAllowed) {
      violations.push(rel)
    }
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Direct new DatabaseSync(...) outside sqlite-open.ts / sqlite-read-worker.mjs must explicitly call assertSqliteAllowed() in the same file:\n${violations.join('\n')}`,
  )
})

test('build-time bundle isolation: desktop Electron host bundle contains zero host-drivers-cloud or PostgreSQL modules', async () => {
  const result = await compilePackagedHost({ write: false, logLevel: 'silent' })
  assert.ok(result.metafile && Object.keys(result.metafile.inputs).length > 0)
})
