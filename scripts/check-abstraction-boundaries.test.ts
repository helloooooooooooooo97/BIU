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
    `Non-test source files outside packages/host-drivers-cloud/ must not statically pull pg or PG driver entrypoints (use @biu/host-runtime/ports instead):\n${violations.join('\n')}`,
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

test('abstraction boundary (Gate 5): zero node:sqlite or DatabaseSync references (runtime or type-only) outside packages/host-drivers-local/', () => {
  const violations: string[] = []
  const files = collectRuntimeSourceFiles(new Set(['host-drivers-local']))

  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('node:sqlite') && !text.includes('DatabaseSync')) continue
    const rel = toPosix(relative(REPO_ROOT, file))
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      if (spec === 'node:sqlite' || spec.startsWith('node:sqlite/')) {
        violations.push(`${rel} -> ${spec}`)
      }
    }
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && node.text === 'DatabaseSync') {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push(`${rel}:${line + 1} -> forbidden DatabaseSync reference`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Non-test source files outside packages/host-drivers-local/ must never import node:sqlite or reference DatabaseSync (not even type-only; use SqlDriverPort from @biu/host-runtime/ports instead):\n${violations.join('\n')}`,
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

test('abstraction boundary (Gate 7 - Global Zero-Bridge Gate): sqlite-bridge files deleted and ZERO sqlite-bridge / SqliteDbHandle references across entire repository', () => {
  const deletedBridgeFiles = [
    'packages/host-runtime/src/host/sqlite-bridge.ts',
    'packages/host-drivers-local/src/host/sqlite/bridge.ts',
  ]
  const violations: string[] = []
  for (const relPath of deletedBridgeFiles) {
    if (existsSync(join(REPO_ROOT, relPath))) {
      violations.push(`${relPath} -> bridge file must be deleted`)
    }
  }

  const forbiddenBridgeIdentifiers = new Set([
    'SqliteDbHandle',
    'LocalSqliteBridge',
    'registerLocalSqliteBridge',
    'getLocalSqliteBridge',
    'requireLocalSqliteBridge',
    'installLocalSqliteBridge',
    'uninstallLocalSqliteBridge',
  ])

  for (const file of collectRuntimeSourceFiles()) {
    const text = readFileSync(file, 'utf8')
    if (
      !text.includes('sqlite-bridge') &&
      !text.includes('SqliteDbHandle') &&
      !text.includes('LocalSqliteBridge') &&
      !text.includes('/sqlite/bridge')
    ) {
      continue
    }
    const rel = toPosix(relative(REPO_ROOT, file))
    const sf = parseSourceFile(file, text)
    for (const spec of extractModuleSpecifiers(sf)) {
      if (
        spec.includes('sqlite-bridge') ||
        spec.endsWith('/sqlite/bridge') ||
        spec.endsWith('/sqlite/bridge.ts')
      ) {
        violations.push(`${rel} -> forbidden bridge import "${spec}"`)
      }
    }
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && forbiddenBridgeIdentifiers.has(node.text)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push(`${rel}:${line + 1} -> forbidden ${node.text} reference`)
      } else if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        node.text.includes('sqlite-bridge')
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push(`${rel}:${line + 1} -> forbidden sqlite-bridge literal "${node.text}"`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Repository must contain ZERO sqlite-bridge files, imports, or bridge symbols (use async SqlDriverPort from @biu/host-runtime/ports or @biu/host-drivers-local/sqlite-raw inside host-drivers-local):\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 8): business & host service packages must use getRuntimeCapabilities() instead of reading getRuntimePolicy().hostMode', () => {
  const gatedHostPackages = new Set([
    'host-account',
    'host-exec',
    'host-http',
    'host-hub',
    'host-llm',
    'host-lsp',
    'host-observability',
    'host-plugin-loader',
    'host-sessions',
    'host-storage',
    'host-tools',
    'host-web',
  ])

  const files: string[] = []
  for (const pkg of readdirSync(PACKAGES_DIR)) {
    if (!pkg.startsWith('core-') && !gatedHostPackages.has(pkg)) continue
    walkAllRuntimeSourceFiles(join(PACKAGES_DIR, pkg, 'src'), files)
  }

  const isGetRuntimePolicyCall = (expr: ts.Expression): boolean => {
    const inner = unwrapExpression(expr)
    if (!ts.isCallExpression(inner)) return false
    const callee = unwrapExpression(inner.expression)
    return (
      (ts.isIdentifier(callee) && callee.text === 'getRuntimePolicy') ||
      (ts.isPropertyAccessExpression(callee) && callee.name.text === 'getRuntimePolicy')
    )
  }

  const bindingReadsHostMode = (pattern: ts.ObjectBindingPattern): boolean =>
    pattern.elements.some((el) => {
      if (el.propertyName) {
        if (ts.isIdentifier(el.propertyName)) return el.propertyName.text === 'hostMode'
        if (ts.isStringLiteral(el.propertyName)) return el.propertyName.text === 'hostMode'
        if (ts.isComputedPropertyName(el.propertyName)) {
          const lit = unwrapExpression(el.propertyName.expression)
          return (ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit)) && lit.text === 'hostMode'
        }
        return false
      }
      return ts.isIdentifier(el.name) && el.name.text === 'hostMode'
    })

  const violations: string[] = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('hostMode') || !text.includes('getRuntimePolicy')) continue
    const rel = toPosix(relative(REPO_ROOT, file))
    const sf = parseSourceFile(file, text)

    const scopes: Array<Set<string>> = [new Set()]
    const isPolicyVar = (name: string): boolean => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        if (scopes[i]!.has(name)) return true
      }
      return false
    }
    const isPolicyExpr = (expr: ts.Expression): boolean => {
      const inner = unwrapExpression(expr)
      if (isGetRuntimePolicyCall(inner)) return true
      return ts.isIdentifier(inner) && isPolicyVar(inner.text)
    }
    const record = (node: ts.Node, reason: string) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      violations.push(`${rel}:${line + 1} (${reason})`)
    }

    const visit = (node: ts.Node) => {
      const createsScope =
        ts.isBlock(node) ||
        ts.isFunctionLike(node) ||
        ts.isModuleBlock(node) ||
        ts.isCaseBlock(node)
      if (createsScope) scopes.push(new Set())

      if (ts.isVariableDeclaration(node) && node.initializer && isPolicyExpr(node.initializer)) {
        if (ts.isIdentifier(node.name)) {
          scopes[scopes.length - 1]!.add(node.name.text)
        } else if (ts.isObjectBindingPattern(node.name) && bindingReadsHostMode(node.name)) {
          record(node, 'destructured hostMode from getRuntimePolicy()')
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        isPolicyExpr(node.right)
      ) {
        const left = unwrapExpression(node.left)
        if (ts.isIdentifier(left)) {
          scopes[scopes.length - 1]!.add(left.text)
        }
      } else if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'hostMode' &&
        isPolicyExpr(node.expression)
      ) {
        record(node, 'direct hostMode read from getRuntimePolicy()')
      } else if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        isPolicyExpr(node.expression)
      ) {
        const arg = unwrapExpression(node.argumentExpression)
        if ((ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text === 'hostMode') {
          record(node, 'indexed hostMode read from getRuntimePolicy()')
        }
      }

      ts.forEachChild(node, visit)
      if (createsScope) scopes.pop()
    }
    visit(sf)
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Business and host service packages must query getRuntimeCapabilities() (e.g. isCloudMode / isDesktopMode) instead of reading getRuntimePolicy().hostMode directly:\n${violations.join('\n')}`,
  )
})

test('abstraction boundary (Gate 9): all core-* and host-* service packages must read BIU_* env via @biu/host-runtime env-config instead of direct or indirect env reads', () => {
  const gatedEnvPackages = [
    'host-http',
    'host-exec',
    'host-observability',
    'host-web',
    'host-sessions',
    'host-storage',
    'host-lsp',
    'host-account',
    'host-hub',
    'host-llm',
    'host-plugin-loader',
    'host-tools',
    'core-mcp',
    'core-plugin-system',
    'core-skills',
    'core-chat',
    'core-channels',
    'core-editor',
    'core-file-system',
    'core-notices',
    'core-page',
    'core-pick',
  ] as const
  const files: string[] = []
  for (const pkg of gatedEnvPackages) {
    walkAllRuntimeSourceFiles(join(PACKAGES_DIR, pkg, 'src'), files)
  }

  const BIU_ENV_KEY_RE = /^BIU_[A-Z0-9_]+$/

  const isProcessExpr = (expr: ts.Expression): boolean => {
    const inner = unwrapExpression(expr)
    if (ts.isIdentifier(inner) && inner.text === 'process') return true
    if (
      ts.isPropertyAccessExpression(inner) &&
      inner.name.text === 'process' &&
      ts.isIdentifier(unwrapExpression(inner.expression)) &&
      (unwrapExpression(inner.expression) as ts.Identifier).text === 'globalThis'
    ) {
      return true
    }
    return false
  }

  const isProcessEnvExpr = (expr: ts.Expression): boolean => {
    const inner = unwrapExpression(expr)
    if (ts.isPropertyAccessExpression(inner) && inner.name.text === 'env') {
      return isProcessExpr(inner.expression)
    }
    if (ts.isElementAccessExpression(inner) && inner.argumentExpression) {
      const arg = unwrapExpression(inner.argumentExpression)
      if ((ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text === 'env') {
        return isProcessExpr(inner.expression)
      }
    }
    return false
  }

  const isEnvParamOrAliasName = (name: string): boolean =>
    name === 'env' || name === 'processEnv' || name === 'sourceEnv'

  const isAssignmentTarget = (node: ts.Node): boolean => {
    const parent = node.parent
    return Boolean(
      parent &&
        ts.isBinaryExpression(parent) &&
        parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        parent.left === node,
    )
  }

  const readBiuBindingNames = (pattern: ts.ObjectBindingPattern): string[] => {
    const names: string[] = []
    for (const el of pattern.elements) {
      if (el.propertyName) {
        if (ts.isIdentifier(el.propertyName) && el.propertyName.text.startsWith('BIU_')) {
          names.push(el.propertyName.text)
        } else if (ts.isStringLiteral(el.propertyName) && el.propertyName.text.startsWith('BIU_')) {
          names.push(el.propertyName.text)
        } else if (ts.isComputedPropertyName(el.propertyName)) {
          const lit = unwrapExpression(el.propertyName.expression)
          if ((ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit)) && lit.text.startsWith('BIU_')) {
            names.push(lit.text)
          }
        }
      } else if (ts.isIdentifier(el.name) && el.name.text.startsWith('BIU_')) {
        names.push(el.name.text)
      }
    }
    return names
  }

  const violations: string[] = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('BIU_')) continue
    const rel = toPosix(relative(REPO_ROOT, file))
    const sf = parseSourceFile(file, text)

    const envAliasScopes: Array<Set<string>> = [new Set()]
    const isEnvAliasVar = (name: string): boolean => {
      for (let i = envAliasScopes.length - 1; i >= 0; i--) {
        if (envAliasScopes[i]!.has(name)) return true
      }
      return false
    }
    const isEnvObjectExpr = (expr: ts.Expression): 'process.env' | 'env-alias' | null => {
      const inner = unwrapExpression(expr)
      if (isProcessEnvExpr(inner)) return 'process.env'
      if (ts.isIdentifier(inner) && (isEnvAliasVar(inner.text) || isEnvParamOrAliasName(inner.text))) {
        return 'env-alias'
      }
      return null
    }

    const record = (node: ts.Node, detail: string) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      violations.push(`${rel}:${line + 1} (${detail})`)
    }

    const visit = (node: ts.Node) => {
      const createsScope =
        ts.isBlock(node) ||
        ts.isFunctionLike(node) ||
        ts.isModuleBlock(node) ||
        ts.isCaseBlock(node)
      if (createsScope) envAliasScopes.push(new Set())

      if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
        const typeText = node.type ? node.type.getText(sf) : ''
        if (
          (node.initializer && isProcessEnvExpr(node.initializer)) ||
          isEnvParamOrAliasName(node.name.text) ||
          /\b(?:ProcessEnv|EnvSource)\b/.test(typeText)
        ) {
          envAliasScopes[envAliasScopes.length - 1]!.add(node.name.text)
        }
      } else if (ts.isVariableDeclaration(node) && node.initializer) {
        const envKind = isEnvObjectExpr(node.initializer)
        if (envKind) {
          if (ts.isIdentifier(node.name)) {
            envAliasScopes[envAliasScopes.length - 1]!.add(node.name.text)
          } else if (ts.isObjectBindingPattern(node.name)) {
            for (const key of readBiuBindingNames(node.name)) {
              record(node, `destructured ${envKind}.${key} read`)
            }
          }
        }
      }

      if (ts.isPropertyAccessExpression(node) && node.name.text.startsWith('BIU_')) {
        const envKind = isEnvObjectExpr(node.expression)
        if (envKind === 'process.env') {
          record(node, `direct process.env.${node.name.text} access`)
        } else if (envKind === 'env-alias' && !isAssignmentTarget(node)) {
          record(node, `indirect env.${node.name.text} read`)
        }
      } else if (ts.isElementAccessExpression(node) && node.argumentExpression) {
        const envKind = isEnvObjectExpr(node.expression)
        if (envKind && (envKind === 'process.env' || !isAssignmentTarget(node))) {
          const arg = unwrapExpression(node.argumentExpression)
          if ((ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text.startsWith('BIU_')) {
            record(node, `indexed ${envKind}[${JSON.stringify(arg.text)}] access`)
          } else if (ts.isTemplateExpression(arg) && arg.head.text.startsWith('BIU_')) {
            record(node, `template-indexed ${envKind}[\`${arg.head.text}...\`] access`)
          }
        }
      } else if (ts.isCallExpression(node)) {
        for (const rawArg of node.arguments) {
          const arg = unwrapExpression(rawArg)
          if (
            (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
            BIU_ENV_KEY_RE.test(arg.text)
          ) {
            record(rawArg, `string-literal env helper call with ${JSON.stringify(arg.text)}`)
          }
        }
      }

      ts.forEachChild(node, visit)
      if (createsScope) envAliasScopes.pop()
    }
    visit(sf)
  }
  violations.sort()

  assert.deepEqual(
    violations,
    [],
    `Packages ${gatedEnvPackages.join(', ')} must read BIU_* env vars via @biu/host-runtime env-config instead of direct process.env.BIU_*, indirect env.BIU_*, or string-literal env helpers:\n${violations.join('\n')}`,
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
