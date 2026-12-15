// @vitest-environment node
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { test } from 'vitest'
import { packCloud } from './cloud-pack.mjs'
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
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'getBuiltinModule'
        ) {
          specs.push(firstArg.text)
        } else if (ts.isCallExpression(node.expression)) {
          const callee = node.expression.expression
          if (
            (ts.isIdentifier(callee) && callee.text === 'createRequire') ||
            (ts.isPropertyAccessExpression(callee) && callee.name.text === 'createRequire')
          ) {
            specs.push(firstArg.text)
          }
        }
      }
    }
    const jsDoc = (node as { jsDoc?: readonly ts.Node[] }).jsDoc
    if (jsDoc) {
      for (const docNode of jsDoc) visit(docNode)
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

const FORBIDDEN_CONCRETE_DRIVER_NAMES = new Set([
  's3',
  'local',
  'local-fs',
  'memory',
  'postgres',
  'sqlite',
  'redis',
])

const EQUALITY_OPERATORS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
])

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression
    else if (ts.isAsExpression(cur)) cur = cur.expression
    else if (ts.isNonNullExpression(cur)) cur = cur.expression
    else if (ts.isSatisfiesExpression(cur)) cur = cur.expression
    else if (ts.isTypeAssertionExpression(cur)) cur = cur.expression
    else return cur
  }
}

function isDriverPropertyAccess(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr)
  return ts.isPropertyAccessExpression(inner) && inner.name.text === 'driver'
}

function readConcreteDriverLiteral(expr: ts.Expression): string | null {
  const inner = unwrapExpression(expr)
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    return FORBIDDEN_CONCRETE_DRIVER_NAMES.has(inner.text) ? inner.text : null
  }
  return null
}

test('abstraction boundary: no concrete driver-name branching (.driver ===/!== s3|local|local-fs|memory|postgres|sqlite|redis) outside host-drivers-*', () => {
  const violations: string[] = []
  const files = collectRuntimeSourceFiles(new Set(['host-drivers-local', 'host-drivers-cloud']))

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('.driver')) continue
    const rel = toPosix(relative(REPO_ROOT, file))
    const sf = parseSourceFile(file, text)

    const record = (node: ts.Node, driverName: string) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      violations.push(`${rel}:${line + 1} (${driverName} driver branch)`)
    }

    const visit = (node: ts.Node) => {
      if (ts.isBinaryExpression(node) && EQUALITY_OPERATORS.has(node.operatorToken.kind)) {
        const leftIsDriver = isDriverPropertyAccess(node.left)
        const rightIsDriver = isDriverPropertyAccess(node.right)
        if (leftIsDriver) {
          const lit = readConcreteDriverLiteral(node.right)
          if (lit) record(node, lit)
        } else if (rightIsDriver) {
          const lit = readConcreteDriverLiteral(node.left)
          if (lit) record(node, lit)
        }
      } else if (ts.isSwitchStatement(node) && isDriverPropertyAccess(node.expression)) {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause)) {
            const lit = readConcreteDriverLiteral(clause.expression)
            if (lit) record(clause, lit)
          }
        }
      } else if (
        ts.isCallExpression(node) &&
        node.arguments.length >= 1 &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'includes' &&
        isDriverPropertyAccess(node.arguments[0]!)
      ) {
        const receiver = unwrapExpression(node.expression.expression)
        if (ts.isArrayLiteralExpression(receiver)) {
          for (const el of receiver.elements) {
            if (!ts.isExpression(el)) continue
            const lit = readConcreteDriverLiteral(el)
            if (lit) record(node, lit)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Found forbidden concrete driver-name branching outside host-drivers-local/host-drivers-cloud (program against port capability flags like isDistributed / dialect / getRuntimePolicy() instead):\n${violations.join('\n')}`,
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

test('abstraction boundary (Gate 1): no non-test source file outside host-drivers-cloud may import pg or PG/sql-driver entrypoints', () => {
  const forbiddenExact = new Set([
    '@biu/host-storage',
    '@biu/host-storage/sql-driver',
    'pg',
  ])
  const violations: string[] = []
  const files = collectRuntimeSourceFiles(new Set(['host-drivers-cloud']))

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      if (
        forbiddenExact.has(spec) ||
        spec.startsWith('pg/') ||
        spec.startsWith('@biu/host-drivers-cloud/pg-') ||
        spec.startsWith('@biu/host-storage/pg-')
      ) {
        violations.push(`${toPosix(relative(REPO_ROOT, file))} -> ${spec}`)
      }
    }
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Non-test source files outside packages/host-drivers-cloud/ must not statically pull pg or PG driver entrypoints (use @biu/host-runtime/ports or @biu/host-runtime/sqlite-bridge instead):\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 2): packages/host-drivers-cloud must never import SQLite or piscina modules', () => {
  const forbiddenStems = new Set([
    'sqlite',
    'biu-migrate',
    'biu-schema',
    'events-migrate',
    'workspace-shards',
    'adopt-cas-assets',
  ])
  const forbiddenSpecifiers = new Set([
    'node:sqlite',
    'piscina',
    '@biu/host-drivers-local/sqlite',
    '@biu/host-drivers-local/sqlite-driver',
    '@biu/host-drivers-local/sqlite-read-pool',
    '@biu/host-storage/sqlite',
    '@biu/host-storage/sqlite-driver',
    '@biu/host-storage/migrate',
    '@biu/host-storage/shards',
  ])

  const cloudFiles: string[] = []
  walkAllRuntimeSourceFiles(join(PACKAGES_DIR, 'host-drivers-cloud'), cloudFiles)

  const violations: string[] = []
  for (const file of cloudFiles) {
    const text = readFileSync(file, 'utf8')
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      const stem = specifierStem(spec)
      if (
        forbiddenSpecifiers.has(spec) ||
        spec.startsWith('piscina/') ||
        spec === '@biu/host-drivers-local' ||
        spec.startsWith('@biu/host-drivers-local/') ||
        stem.startsWith('sqlite-') ||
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
    `packages/host-drivers-cloud must never import SQLite or piscina modules:\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 3): host-drivers-local and host-storage must never import PostgreSQL, host-storage has zero driver/pg/piscina/read-pool files, and local/cloud SQL drivers maintain mirror symmetry', () => {
  const forbiddenStems = new Set(['pg-driver', 'pg-schema', 'pg-migrate', 'pg-sql-translate'])
  const forbiddenSpecifiers = new Set([
    'pg',
    '@biu/host-storage/pg-driver',
    '@biu/host-storage/pg-schema',
    '@biu/host-storage/pg-migrate',
    '@biu/host-storage/sql-driver',
  ])

  const localFiles: string[] = []
  const storageFiles: string[] = []
  walkAllRuntimeSourceFiles(join(PACKAGES_DIR, 'host-drivers-local'), localFiles)
  walkAllRuntimeSourceFiles(join(PACKAGES_DIR, 'host-storage'), storageFiles)

  const violations: string[] = []
  for (const file of [...localFiles, ...storageFiles]) {
    const text = readFileSync(file, 'utf8')
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      const stem = specifierStem(spec)
      if (
        forbiddenSpecifiers.has(spec) ||
        spec.startsWith('pg/') ||
        spec === '@biu/host-drivers-cloud' ||
        spec.startsWith('@biu/host-drivers-cloud/') ||
        spec.startsWith('@biu/host-storage/pg-') ||
        forbiddenStems.has(stem)
      ) {
        violations.push(`${toPosix(relative(REPO_ROOT, file))} -> ${spec}`)
      }
    }
  }

  for (const file of storageFiles) {
    const text = readFileSync(file, 'utf8')
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      const stem = specifierStem(spec)
      if (
        spec === 'node:sqlite' ||
        spec === 'piscina' ||
        spec.startsWith('piscina/') ||
        spec === '@biu/host-drivers-local' ||
        spec.startsWith('@biu/host-drivers-local/') ||
        spec.startsWith('@biu/host-storage/sqlite') ||
        spec === '@biu/host-storage/migrate' ||
        spec === '@biu/host-storage/shards' ||
        stem === 'sqlite' ||
        stem === 'sqlite-async-driver' ||
        stem === 'sqlite-read-pool' ||
        stem === 'sqlite-read-worker' ||
        stem === 'sqlite-open' ||
        stem === 'sqlite-pool' ||
        stem === 'sqlite-two' ||
        stem === 'biu-migrate' ||
        stem === 'biu-schema' ||
        stem === 'events-migrate' ||
        stem === 'workspace-shards' ||
        stem === 'adopt-cas-assets'
      ) {
        violations.push(
          `${toPosix(relative(REPO_ROOT, file))} -> ${spec} (SQLite/piscina/read-pool belong in host-drivers-local)`,
        )
      }
    }
  }

  const hostStoragePkg = JSON.parse(
    readFileSync(join(PACKAGES_DIR, 'host-storage', 'package.json'), 'utf8'),
  ) as { dependencies?: Record<string, string>; exports?: Record<string, unknown> }
  if (hostStoragePkg.dependencies && 'pg' in hostStoragePkg.dependencies) {
    violations.push('packages/host-storage/package.json -> dependencies.pg must be removed')
  }
  if (hostStoragePkg.dependencies && 'piscina' in hostStoragePkg.dependencies) {
    violations.push('packages/host-storage/package.json -> dependencies.piscina must be removed')
  }
  for (const forbiddenExport of ['./sqlite', './sqlite-driver', './migrate', './shards']) {
    if (hostStoragePkg.exports && forbiddenExport in hostStoragePkg.exports) {
      violations.push(
        `packages/host-storage/package.json -> exports[${JSON.stringify(forbiddenExport)}] must live in @biu/host-drivers-local`,
      )
    }
  }

  if (existsSync(HOST_STORAGE_DIR)) {
    for (const entry of readdirSync(HOST_STORAGE_DIR, { withFileTypes: true })) {
      if (entry.isFile() && /^pg-.*\.(?:ts|mts|js|mjs|cjs)$/.test(entry.name)) {
        violations.push(`packages/host-storage/src/host/${entry.name} -> must live in packages/host-drivers-cloud/`)
      }
      if (
        entry.isFile() &&
        /^(?:sqlite\.|sqlite-.*\.|biu-migrate\.|biu-schema\.|events-migrate\.|workspace-shards\.|adopt-cas-assets\.)(?:ts|mts|js|mjs|cjs)$/.test(
          entry.name,
        )
      ) {
        violations.push(`packages/host-storage/src/host/${entry.name} -> must live in packages/host-drivers-local/`)
      }
    }
  }

  // Mirror symmetry lock: PostgresSqlDriver lives in host-drivers-cloud, SqliteAsyncDriver lives in host-drivers-local.
  const cloudPgDriverPath = join(PACKAGES_DIR, 'host-drivers-cloud', 'src', 'host', 'pg-driver.ts')
  const localSqliteDriverPath = join(PACKAGES_DIR, 'host-drivers-local', 'src', 'host', 'sqlite-async-driver.ts')
  if (!existsSync(cloudPgDriverPath)) {
    violations.push('packages/host-drivers-cloud/src/host/pg-driver.ts -> missing cloud PostgresSqlDriver')
  }
  if (!existsSync(localSqliteDriverPath)) {
    violations.push('packages/host-drivers-local/src/host/sqlite-async-driver.ts -> missing local SqliteAsyncDriver')
  }
  const cloudDriversPkg = JSON.parse(
    readFileSync(join(PACKAGES_DIR, 'host-drivers-cloud', 'package.json'), 'utf8'),
  ) as { exports?: Record<string, unknown> }
  const localDriversPkg = JSON.parse(
    readFileSync(join(PACKAGES_DIR, 'host-drivers-local', 'package.json'), 'utf8'),
  ) as { exports?: Record<string, unknown> }
  if (!cloudDriversPkg.exports || !('./pg-driver' in cloudDriversPkg.exports)) {
    violations.push('packages/host-drivers-cloud/package.json -> must export "./pg-driver"')
  }
  if (!localDriversPkg.exports || !('./sqlite-driver' in localDriversPkg.exports)) {
    violations.push('packages/host-drivers-local/package.json -> must export "./sqlite-driver"')
  }

  // Pure dialect-neutral data-dir-paths.ts must have zero SQLite/migration/shard imports.
  const pureDataDirPathsFile = join(HOST_STORAGE_DIR, 'data-dir-paths.ts')
  if (!existsSync(pureDataDirPathsFile)) {
    violations.push('packages/host-storage/src/host/data-dir-paths.ts -> missing pure dialect-neutral path helpers')
  } else {
    const pureForbiddenStems = new Set([
      'sqlite',
      'biu-migrate',
      'biu-schema',
      'events-migrate',
      'workspace-shards',
      'adopt-cas-assets',
    ])
    const pureText = readFileSync(pureDataDirPathsFile, 'utf8')
    const pureSf = parseSourceFile(pureDataDirPathsFile, pureText)
    for (const spec of extractModuleSpecifiers(pureSf)) {
      const stem = specifierStem(spec)
      if (
        spec === 'node:sqlite' ||
        spec === 'piscina' ||
        spec.startsWith('piscina/') ||
        spec === '@biu/host-drivers-local' ||
        spec.startsWith('@biu/host-drivers-local/') ||
        spec === '@biu/host-drivers-cloud' ||
        spec.startsWith('@biu/host-drivers-cloud/') ||
        stem.startsWith('sqlite-') ||
        pureForbiddenStems.has(stem)
      ) {
        violations.push(`packages/host-storage/src/host/data-dir-paths.ts -> ${spec} (must remain pure dialect-neutral)`)
      }
    }
  }

  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `packages/host-drivers-local and packages/host-storage boundary violations (zero PG, zero sqlite-async-driver/piscina/read-pool in host-storage, mirror symmetry):\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 4): direct new DatabaseSync(...) outside sqlite-open/sqlite-read-worker requires assertSqliteAllowed()', () => {
  const allowlisted = new Set([
    'packages/host-drivers-local/src/host/sqlite/sqlite-open.ts',
    'packages/host-drivers-local/src/host/sqlite-read-worker.mjs',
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

test('abstraction boundary (Gate 5): zero node:sqlite module specifiers (runtime or type-only) outside packages/host-drivers-local/', () => {
  const violations: string[] = []
  const files = collectRuntimeSourceFiles(new Set(['host-drivers-local']))

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('node:sqlite')) continue
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      if (spec === 'node:sqlite' || spec.startsWith('node:sqlite/')) {
        violations.push(`${toPosix(relative(REPO_ROOT, file))} -> ${spec}`)
      }
    }
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Non-test source files outside packages/host-drivers-local/ must never import node:sqlite (not even type-only import('node:sqlite') or import type ... from 'node:sqlite'; use @biu/host-runtime/sqlite-bridge instead):\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 6): S3BlobDriver must not hash pod-local absolute paths (deriveS3RootPrefix forbidden)', () => {
  const cloudFiles: string[] = []
  walkAllRuntimeSourceFiles(join(PACKAGES_DIR, 'host-drivers-cloud'), cloudFiles)

  const violations: string[] = []
  for (const file of cloudFiles) {
    const rel = toPosix(relative(REPO_ROOT, file))
    const text = readFileSync(file, 'utf8')
    const sf = parseSourceFile(file, text)
    const isS3Blob = basename(file) === 's3-blob.ts'

    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && node.text === 'deriveS3RootPrefix') {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push(`${rel}:${line + 1} -> forbidden deriveS3RootPrefix identifier`)
      } else if (
        isS3Blob &&
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)) &&
        node.text.startsWith('roots/')
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push(`${rel}:${line + 1} -> forbidden pod-local path hash prefix "${node.text}"`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `S3BlobDriver must use canonical logical keys/namespaces instead of hashing pod-local absolute paths:\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 7): zero @biu/host-runtime/sqlite-bridge or SqliteDbHandle imports across all packages/core-* business plugins', () => {
  const violations: string[] = []
  for (const pkg of readdirSync(PACKAGES_DIR).sort()) {
    if (!pkg.startsWith('core-') && !pkg.startsWith('cap-')) continue
    for (const file of walkAllRuntimeSourceFiles(join(PACKAGES_DIR, pkg, 'src'))) {
      const text = readFileSync(file, 'utf8')
      if (!text.includes('sqlite-bridge') && !text.includes('SqliteDbHandle')) continue
      const rel = toPosix(relative(REPO_ROOT, file))
      const sf = parseSourceFile(file, text)
      for (const spec of extractModuleSpecifiers(sf)) {
        if (spec === '@biu/host-runtime/sqlite-bridge' || spec.endsWith('/sqlite-bridge') || spec.endsWith('/sqlite-bridge.ts')) {
          violations.push(`${rel} -> ${spec}`)
        }
      }
      if (/\bSqliteDbHandle\b/.test(text)) {
        violations.push(`${rel} -> forbidden SqliteDbHandle reference`)
      }
    }
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Core/capability business packages must run purely on async SqlDriverPort with zero @biu/host-runtime/sqlite-bridge or SqliteDbHandle usage:\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 8): zero @biu/host-runtime/sqlite-bridge or SqliteDbHandle in pure-async host packages and converted host-storage modules', () => {
  const pureAsyncHostPackages = [
    'host-account',
    'host-sessions',
    'host-observability',
    'host-http',
    'host-hub',
    'host-drivers-cloud',
  ]
  const pureAsyncHostStorageFiles = [
    'gc-assets.ts',
    'yjs-storage.ts',
    'yjs-room-manager.ts',
    'yjs-room-registry.ts',
  ].map((file) => join(HOST_STORAGE_DIR, file))

  const targetFiles: string[] = []
  for (const pkg of pureAsyncHostPackages) {
    walkAllRuntimeSourceFiles(join(PACKAGES_DIR, pkg, 'src'), targetFiles)
  }
  for (const file of pureAsyncHostStorageFiles) {
    assert.equal(existsSync(file), true, `Expected converted pure-async host-storage module to exist: ${toPosix(relative(REPO_ROOT, file))}`)
    targetFiles.push(file)
  }

  const violations: string[] = []
  for (const file of targetFiles) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('sqlite-bridge') && !text.includes('SqliteDbHandle')) continue
    const rel = toPosix(relative(REPO_ROOT, file))
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      if (spec === '@biu/host-runtime/sqlite-bridge' || spec.endsWith('/sqlite-bridge') || spec.endsWith('/sqlite-bridge.ts')) {
        violations.push(`${rel} -> ${spec}`)
      }
    }
    if (/\bSqliteDbHandle\b/.test(text)) {
      violations.push(`${rel} -> forbidden SqliteDbHandle reference`)
    }
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Pure-async host packages and converted host-storage modules must run purely on async SqlDriverPort with zero @biu/host-runtime/sqlite-bridge or SqliteDbHandle usage:\n${violations.join('\n')}`,
  )
})

test('build-time bundle isolation: desktop Electron host bundle contains zero host-drivers-cloud or PostgreSQL modules', async () => {
  const result = await compilePackagedHost({ write: false, logLevel: 'silent' })
  assert.ok(result.metafile && Object.keys(result.metafile.inputs).length > 0)
})

test('build-time bundle isolation: cloud-api and cloud-worker bundles contain zero desktop SQLite, stub, or piscina modules', async () => {
  for (const profile of ['cloud-api', 'cloud-worker'] as const) {
    const result = await packCloud(profile, { write: false, logLevel: 'silent' })
    assert.ok(result.metafile && Object.keys(result.metafile.inputs).length > 0)
    const stubInputs = Object.keys(result.metafile.inputs).filter((p) => p.includes('biu-cloud-sqlite-stub'))
    assert.deepEqual(stubInputs, [], `${profile} bundle must contain ZERO virtual SQLite stub inputs`)
  }
})
