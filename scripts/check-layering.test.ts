import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { test } from 'vitest'
import assert from 'node:assert/strict'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const PACKAGES_DIR = join(REPO_ROOT, 'packages')

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      walkTsFiles(join(dir, entry.name), out)
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.includes('.test.') &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

const IMPORT_SPEC_RE = /(?:from|import)\s+['"]([^'"]+)['"]/g
const ALL_IMPORT_SPEC_RE = /(?:from|import)\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

function extractImportSpecs(text: string, includeDynamic = false): string[] {
  const re = includeDynamic ? ALL_IMPORT_SPEC_RE : IMPORT_SPEC_RE
  const specs: string[] = []
  let match: RegExpExecArray | null
  re.lastIndex = 0
  while ((match = re.exec(text))) {
    const spec = match[1] ?? match[2]
    if (spec) specs.push(spec)
  }
  return specs
}

type PackageMeta = {
  dir: string
  name: string
  exports: Record<string, unknown>
}

function loadPackageNameMap() {
  const nameToDir = new Map<string, string>()
  const dirToName = new Map<string, string>()
  const nameToMeta = new Map<string, PackageMeta>()
  for (const dir of readdirSync(PACKAGES_DIR)) {
    const pkgJson = join(PACKAGES_DIR, dir, 'package.json')
    if (!existsSync(pkgJson)) continue
    const meta = JSON.parse(readFileSync(pkgJson, 'utf8')) as {
      name?: string
      exports?: Record<string, unknown>
    }
    const name = meta.name || dir
    nameToDir.set(name, dir)
    dirToName.set(dir, name)
    nameToMeta.set(name, { dir, name, exports: meta.exports ?? {} })
  }
  return { nameToDir, dirToName, nameToMeta }
}

function resolveBiuExportTarget(spec: string, nameToMeta: Map<string, PackageMeta>): string | null {
  if (!spec.startsWith('@biu/')) return null
  const parts = spec.split('/')
  if (parts.length < 2) return null
  const pkgName = `${parts[0]}/${parts[1]}`
  const meta = nameToMeta.get(pkgName)
  if (!meta) return null
  const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.'
  let entry = meta.exports[subpath]
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const obj = entry as Record<string, unknown>
    entry = obj.import ?? obj.default ?? obj.types
  }
  if (typeof entry !== 'string') return null
  return `packages/${meta.dir}/${entry.replace(/^\.\//, '')}`
}

test('monorepo layering: host/ never imports web/ and web/ or packages/web-* never imports host/ (including resolved @biu/* exports)', () => {
  const { nameToMeta } = loadPackageNameMap()
  const violations: string[] = []
  for (const pkg of readdirSync(PACKAGES_DIR)) {
    const hostDir = join(PACKAGES_DIR, pkg, 'src', 'host')
    for (const file of walkTsFiles(hostDir)) {
      const text = readFileSync(file, 'utf8')
      const literalMatches = text.match(/from\s+['"][^'"]*\/web\/[^'"]*['"]/g)
      if (literalMatches?.length) {
        violations.push(`${relative(REPO_ROOT, file)}: ${literalMatches.join(', ')}`)
      }
      for (const spec of extractImportSpecs(text, true)) {
        const resolved = resolveBiuExportTarget(spec, nameToMeta)
        if (resolved && resolved.includes('/src/web/')) {
          violations.push(`${relative(REPO_ROOT, file)}: ${spec} -> ${resolved}`)
        }
      }
    }
    const webRoots =
      pkg.startsWith('web-') || pkg === 'biu-ui'
        ? [join(PACKAGES_DIR, pkg, 'src')]
        : [join(PACKAGES_DIR, pkg, 'src', 'web')]
    for (const webDir of webRoots) {
      for (const file of walkTsFiles(webDir)) {
        const text = readFileSync(file, 'utf8')
        const literalMatches = text.match(/from\s+['"][^'"]*\/host\/[^'"]*['"]/g)
        if (literalMatches?.length) {
          violations.push(`${relative(REPO_ROOT, file)}: ${literalMatches.join(', ')}`)
        }
        for (const spec of extractImportSpecs(text, true)) {
          const resolved = resolveBiuExportTarget(spec, nameToMeta)
          if (resolved && resolved.includes('/src/host/')) {
            violations.push(`${relative(REPO_ROOT, file)}: ${spec} -> ${resolved}`)
          }
        }
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Found cross-layer host <-> web imports (move isomorphic logic to @biu/types or src/shared/):\n${violations.join('\n')}`,
  )
})

test('pure host boundary: packages/host-* must be pure server-side (no src/web directory)', () => {
  const violations: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR).sort()) {
    if (!dir.startsWith('host-')) continue
    if (existsSync(join(PACKAGES_DIR, dir, 'src', 'web'))) {
      violations.push(`packages/${dir}/src/web`)
    }
  }
  assert.deepEqual(
    violations,
    [],
    `packages/host-* must be pure server-side; full-stack plugins belong in core-* or cap-*:\n${violations.join('\n')}`,
  )
})

test('unified entrypoints: no relative imports escaping package root', () => {
  const escapes: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR)) {
    const pkgRoot = resolve(PACKAGES_DIR, dir)
    const srcDir = join(pkgRoot, 'src')
    for (const file of walkTsFiles(srcDir)) {
      const text = readFileSync(file, 'utf8')
      for (const spec of extractImportSpecs(text)) {
        if (!spec.startsWith('.')) continue
        const target = resolve(file, '..', spec)
        if (!target.startsWith(pkgRoot + '/') && target !== pkgRoot) {
          escapes.push(`${relative(REPO_ROOT, file)} -> ${spec}`)
        }
      }
    }
  }
  assert.deepEqual(
    escapes,
    [],
    `Found relative imports escaping package boundary (use package exports instead):\n${escapes.join('\n')}`,
  )
})

test('unified entrypoints: web/ shell must not deep-import package internals', () => {
  // web/ 是装配层（只做入口与装配），必须通过 @biu/<pkg>/<export> 消费各包；
  // 直接写 ../packages/<pkg>/src/... 会绕过 package.json exports 契约，
  // 让「改了包内部路径就全局炸」的耦合重新长回来。
  const webDir = join(REPO_ROOT, 'web')
  const escapes: string[] = []
  for (const file of walkTsFiles(webDir)) {
    const text = readFileSync(file, 'utf8')
    for (const spec of extractImportSpecs(text)) {
      if (!spec.startsWith('.')) continue
      const target = resolve(file, '..', spec)
      if (target.startsWith(join(REPO_ROOT, 'packages') + '/')) {
        escapes.push(`${relative(REPO_ROOT, file)} -> ${spec}`)
      }
    }
  }
  assert.deepEqual(
    escapes,
    [],
    `web/ shell must import packages via their exports (e.g. @biu/core-file-system/database-path), not by relative path into packages/:\n${escapes.join('\n')}`,
  )
})

test('unidirectional dependencies: package source import graph is acyclic (DAG)', () => {
  const { nameToDir, dirToName } = loadPackageNameMap()
  const graph = new Map<string, string[]>()
  for (const [dir, pkgName] of dirToName) {
    const deps = new Set<string>()
    for (const file of walkTsFiles(join(PACKAGES_DIR, dir, 'src'))) {
      const text = readFileSync(file, 'utf8')
      for (const spec of extractImportSpecs(text)) {
        if (!spec.startsWith('@biu/')) continue
        const targetPkg = spec.split('/').slice(0, 2).join('/')
        if (targetPkg !== pkgName && nameToDir.has(targetPkg)) deps.add(targetPkg)
      }
    }
    graph.set(pkgName, [...deps])
  }
  const cycles: string[][] = []
  const visited = new Set<string>()
  const stack = new Set<string>()
  const dfs = (u: string, trail: string[]) => {
    visited.add(u)
    stack.add(u)
    for (const v of graph.get(u) ?? []) {
      if (stack.has(v)) cycles.push([...trail.slice(trail.indexOf(v)), v])
      else if (!visited.has(v)) dfs(v, [...trail, v])
    }
    stack.delete(u)
  }
  for (const node of graph.keys()) {
    if (!visited.has(node)) dfs(node, [node])
  }
  assert.deepEqual(
    cycles,
    [],
    `Found package-level dependency cycles:\n${cycles.map((c) => c.join(' -> ')).join('\n')}`,
  )
})

test('global singletons: no hidden globalThis __biuPendingPageBlockEnables channel', () => {
  const hits: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR)) {
    for (const file of walkTsFiles(join(PACKAGES_DIR, dir, 'src'))) {
      const text = readFileSync(file, 'utf8')
      if (text.includes('__biuPendingPageBlockEnables')) {
        hits.push(relative(REPO_ROOT, file))
      }
    }
  }
  assert.deepEqual(hits, [], `Found hidden globalThis state channel:\n${hits.join('\n')}`)
})

test('unified entrypoints: no raw fetch("/api/...") outside api-client.ts', () => {
  const hits: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR)) {
    for (const file of walkTsFiles(join(PACKAGES_DIR, dir, 'src'))) {
      if (file.endsWith('web-client/src/api-client.ts') || file.includes('/marketing-site/') || file.includes('/web-marketing-site/')) continue
      const text = readFileSync(file, 'utf8')
      if (/(?<![.\w$])fetch\s*\(\s*[`'"]\/api\//.test(text)) {
        hits.push(relative(REPO_ROOT, file))
      }
    }
  }
  assert.deepEqual(
    hits,
    [],
    `Found raw fetch("/api/...") calls (use apiFetch from @biu/web-client/api-client):\n${hits.join('\n')}`,
  )
})

test('unified entrypoints: no raw localStorage/sessionStorage outside client-storage.ts', () => {
  const hits: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR)) {
    for (const file of walkTsFiles(join(PACKAGES_DIR, dir, 'src'))) {
      if (file.endsWith('web-client/src/client-storage.ts') || file.includes('/marketing-site/') || file.includes('/web-marketing-site/')) continue
      const text = readFileSync(file, 'utf8')
      if (/\b(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\b/.test(text)) {
        hits.push(relative(REPO_ROOT, file))
      }
    }
  }
  assert.deepEqual(
    hits,
    [],
    `Found raw localStorage/sessionStorage calls (use @biu/web-client/client-storage):\n${hits.join('\n')}`,
  )
})

test('dependency hygiene: every imported @biu/* package is declared in package.json (no phantom deps)', () => {
  const { nameToDir, dirToName } = loadPackageNameMap()
  const missing: string[] = []
  for (const [dir, selfName] of dirToName) {
    const pkg = JSON.parse(readFileSync(join(PACKAGES_DIR, dir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    const declared = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ])
    for (const file of walkTsFiles(join(PACKAGES_DIR, dir, 'src'))) {
      const text = readFileSync(file, 'utf8')
      for (const spec of extractImportSpecs(text)) {
        if (!spec.startsWith('@biu/')) continue
        const targetPkg = spec.split('/').slice(0, 2).join('/')
        if (targetPkg !== selfName && nameToDir.has(targetPkg) && !declared.has(targetPkg)) {
          missing.push(`${dir} missing ${targetPkg} (imported in ${relative(REPO_ROOT, file)})`)
        }
      }
    }
  }
  assert.deepEqual(missing, [], `Found undeclared phantom @biu/* dependencies:\n${missing.join('\n')}`)
})

test('unidirectional dependencies: L2 web-app-shell never imports L3 @biu/core-* plugins', () => {
  const violations: string[] = []
  for (const file of walkTsFiles(join(PACKAGES_DIR, 'web-app-shell', 'src'))) {
    const text = readFileSync(file, 'utf8')
    for (const spec of extractImportSpecs(text)) {
      if (spec.startsWith('@biu/core-')) {
        violations.push(`${relative(REPO_ROOT, file)} -> ${spec}`)
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `L2 web-app-shell must not import L3 @biu/core-* plugins (use data-bridge/slots instead):\n${violations.join('\n')}`,
  )
})

test('global singletons: no monkey-patching global window.fetch or globalThis.fetch', () => {
  const hits: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR)) {
    for (const file of walkTsFiles(join(PACKAGES_DIR, dir, 'src'))) {
      // `web-client/src/workspace-transport.ts` (`installGlobalWorkspaceTransport`) is the sole
      // authorized global fetch/WebSocket transport router so third-party plugins route
      // directly to the active cloud workspace origin without a local proxy hop.
      if (
        file.endsWith('web-client/src/workspace-transport.ts') ||
        file.endsWith('host-observability/src/host/outbound-tracker.ts')
      ) {
        continue
      }
      const text = readFileSync(file, 'utf8')
      if (/\b(?:window|globalThis)\.fetch\s*=/.test(text)) {
        hits.push(relative(REPO_ROOT, file))
      }
    }
  }
  assert.deepEqual(
    hits,
    [],
    `Found global fetch monkey-patching (use registerApiRequestInterceptor from @biu/web-client/api-client):\n${hits.join('\n')}`,
  )
})

test('runtime policy boundary: core-* and cap-* plugins query @biu/host-runtime/runtime instead of isOnlineRuntime/BIU_ONLINE', () => {
  const violations: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR)) {
    if (!dir.startsWith('core-') && !dir.startsWith('cap-')) continue
    for (const file of walkTsFiles(join(PACKAGES_DIR, dir, 'src'))) {
      const text = readFileSync(file, 'utf8')
      if (/\bisOnlineRuntime\b|\bBIU_ONLINE\b/.test(text)) {
        violations.push(relative(REPO_ROOT, file))
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Business plugins must query getRuntimePolicy() from @biu/host-runtime/runtime instead of reading isOnlineRuntime/BIU_ONLINE directly:\n${violations.join('\n')}`,
  )
})

/**
 * Foundation packages strictly enforced at 0 intra-package runtime import cycles.
 */
const ZERO_RUNTIME_CYCLE_FOUNDATION_PACKAGES = [
  'types',
  'type-file-system',
  'biu-ui',
  'web-client',
  'web-sandbox',
  'host-runtime',
  'host-storage',
  'host-plugin-loader',
  'host-tools',
  'host-exec',
  'host-sessions',
  'core-chat',
  'core-channels',
] as const

/**
 * Ratchet ceiling for intra-package static runtime import cycles across all packages.
 *
 * Baseline before Phases 2-3 package splits: 12 intra-package runtime cycles.
 * - Phase 2 (#2707): broke 1 cycle (api-client <-> workspace-transport via @biu/web-client).
 * - Phase 3 (#2705): broke 2 cycles (biu-migrate <-> biu-schema, data-dir <-> workspace-shards via @biu/host-storage).
 * - Batch B (#2709): broke 1 cycle (host-sessions: extracted derive-messages.ts from host/index.ts).
 * - Batch C: broke 1 cycle (core-channels: channels-collection.ts imports sniffChannelVisionMime from channel-types.ts & type-only ChannelService).
 * - Polish Track 1: broke all remaining 7 cycles across core-editor (1), core-plugin-system (1), and core-file-system (5).
 *
 * Locked at 0: every package in packages/* must maintain 0 intra-package static runtime import cycles.
 */
const MAX_INTRA_PACKAGE_RUNTIME_CYCLES = 0

function extractRuntimeRelativeImports(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false)
  const specs: string[] = []
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause
      if (clause) {
        if (clause.isTypeOnly) continue
        if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          continue
        }
      }
      if (stmt.moduleSpecifier.text.startsWith('.')) {
        specs.push(stmt.moduleSpecifier.text)
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      if (stmt.isTypeOnly) continue
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        continue
      }
      if (stmt.moduleSpecifier.text.startsWith('.')) {
        specs.push(stmt.moduleSpecifier.text)
      }
    }
  }
  return specs
}

function resolveRelativeTsTarget(fromFile: string, spec: string, fileSet: ReadonlySet<string>): string | null {
  const base = resolve(dirname(fromFile), spec)
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ]
  if (base.endsWith('.js') || base.endsWith('.jsx')) {
    const stem = base.replace(/\.jsx?$/, '')
    candidates.push(`${stem}.ts`, `${stem}.tsx`)
  }
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate
  }
  return null
}

function findNonTrivialSccs(graph: Map<string, string[]>): string[][] {
  let nextIndex = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const sccs: string[][] = []

  const strongConnect = (v: string) => {
    indices.set(v, nextIndex)
    lowlink.set(v, nextIndex)
    nextIndex += 1
    stack.push(v)
    onStack.add(v)

    for (const w of graph.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = []
      while (true) {
        const w = stack.pop()!
        onStack.delete(w)
        comp.push(w)
        if (w === v) break
      }
      if (comp.length > 1 || (comp.length === 1 && (graph.get(comp[0]) ?? []).includes(comp[0]))) {
        sccs.push(comp.sort())
      }
    }
  }

  for (const node of graph.keys()) {
    if (!indices.has(node)) strongConnect(node)
  }
  return sccs
}

function findElementaryCyclesInScc(scc: string[], graph: Map<string, string[]>): string[][] {
  if (scc.length === 1) return [[scc[0], scc[0]]]
  const cycles: string[][] = []
  for (let startIdx = 0; startIdx < scc.length; startIdx += 1) {
    const start = scc[startIdx]
    const allowed = new Set(scc.slice(startIdx))
    const trail = [start]
    const onTrail = new Set([start])
    const dfs = (u: string) => {
      for (const v of graph.get(u) ?? []) {
        if (!allowed.has(v)) continue
        if (v === start) {
          cycles.push([...trail, start])
        } else if (!onTrail.has(v)) {
          onTrail.add(v)
          trail.push(v)
          dfs(v)
          trail.pop()
          onTrail.delete(v)
        }
      }
    }
    dfs(start)
  }
  return cycles
}

function detectIntraPackageRuntimeCycles(pkgDir: string): string[] {
  const srcDir = join(PACKAGES_DIR, pkgDir, 'src')
  const files = walkTsFiles(srcDir).sort()
  if (files.length === 0) return []
  const fileSet = new Set(files)
  const graph = new Map<string, string[]>()
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const deps = new Set<string>()
    for (const spec of extractRuntimeRelativeImports(file, text)) {
      const target = resolveRelativeTsTarget(file, spec, fileSet)
      if (target) deps.add(target)
    }
    graph.set(file, [...deps].sort())
  }
  const cycles: string[] = []
  for (const scc of findNonTrivialSccs(graph)) {
    for (const cycle of findElementaryCyclesInScc(scc, graph)) {
      cycles.push(cycle.map((f) => relative(srcDir, f).replace(/\\/g, '/')).join(' -> '))
    }
  }
  return cycles.sort()
}

test('intra-package runtime cycles: 0 in foundation packages and ratchet ceiling across all packages', () => {
  const allPackages = readdirSync(PACKAGES_DIR).sort()
  const cyclesByPackage = new Map<string, string[]>()
  for (const pkg of allPackages) {
    const cycles = detectIntraPackageRuntimeCycles(pkg)
    if (cycles.length > 0) cyclesByPackage.set(pkg, cycles)
  }

  const foundationViolations: string[] = []
  for (const pkg of ZERO_RUNTIME_CYCLE_FOUNDATION_PACKAGES) {
    assert.ok(
      existsSync(join(PACKAGES_DIR, pkg, 'src')),
      `Expected foundation package directory packages/${pkg}/src to exist`,
    )
    const cycles = cyclesByPackage.get(pkg) ?? []
    for (const cycle of cycles) {
      foundationViolations.push(`${pkg}: ${cycle}`)
    }
  }
  assert.deepEqual(
    foundationViolations,
    [],
    `Foundation packages must have 0 intra-package runtime import cycles:\n${foundationViolations.join('\n')}`,
  )

  const allCycles: string[] = []
  for (const [pkg, cycles] of cyclesByPackage) {
    for (const cycle of cycles) {
      allCycles.push(`${pkg}: ${cycle}`)
    }
  }
  assert.ok(
    allCycles.length <= MAX_INTRA_PACKAGE_RUNTIME_CYCLES,
    `Intra-package runtime import cycle count (${allCycles.length}) exceeded ratchet ceiling MAX_INTRA_PACKAGE_RUNTIME_CYCLES (${MAX_INTRA_PACKAGE_RUNTIME_CYCLES}).\n` +
      `Detected cycles:\n${allCycles.join('\n')}`,
  )
})

const SOURCE_SEPARATION_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])

function walkNonTestSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out') continue
      walkNonTestSourceFiles(join(dir, entry.name), out)
    } else if (entry.isFile()) {
      const ext = extname(entry.name)
      if (!SOURCE_SEPARATION_EXTS.has(ext)) continue
      if (entry.name.includes('.test.') || entry.name.includes('.spec.')) continue
      if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.mts') || entry.name.endsWith('.d.cts')) continue
      out.push(join(dir, entry.name))
    }
  }
  return out
}

const astSpecsCache = new Map<string, string[]>()

function extractAstModuleSpecifiers(filePath: string, text: string): string[] {
  const cached = astSpecsCache.get(filePath)
  if (cached) return cached
  const ext = extname(filePath)
  const kind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.js' || ext === '.mjs' || ext === '.cjs'
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false, kind)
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
  astSpecsCache.set(filePath, specs)
  return specs
}

function collectPackagesAndHostNonTestSources(): string[] {
  const files: string[] = []
  for (const pkg of readdirSync(PACKAGES_DIR)) {
    walkNonTestSourceFiles(join(PACKAGES_DIR, pkg, 'src'), files)
  }
  walkNonTestSourceFiles(join(REPO_ROOT, 'host'), files)
  return files
}

test('source separation (Gate 1): local SQLite driver isolation — only packages/host-drivers-local may import @biu/host-drivers-local*, node:sqlite, or piscina', () => {
  const violations: string[] = []
  for (const file of collectPackagesAndHostNonTestSources()) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, '/')
    if (rel.startsWith('packages/host-drivers-local/')) continue
    const text = readFileSync(file, 'utf8')
    for (const spec of extractAstModuleSpecifiers(file, text)) {
      if (
        spec === '@biu/host-drivers-local' ||
        spec.startsWith('@biu/host-drivers-local/') ||
        spec === 'node:sqlite' ||
        spec === 'piscina' ||
        spec.startsWith('piscina/')
      ) {
        violations.push(`${rel} -> ${spec}`)
      }
    }
  }
  violations.sort()
  assert.deepEqual(
    violations,
    [],
    `Only packages/host-drivers-local/** may import @biu/host-drivers-local*, node:sqlite, or piscina (use SqlDriverPort from @biu/host-runtime/ports or @biu/host-drivers-local/sqlite-raw inside host-drivers-local instead):\n${violations.join('\n')}`,
  )
}, 30_000)

test('source separation (Gate 2): cloud driver isolation — only packages/host-drivers-cloud may import @biu/host-drivers-cloud*, pg, ioredis, or @aws-sdk/*', () => {
  const violations: string[] = []
  for (const file of collectPackagesAndHostNonTestSources()) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, '/')
    if (rel.startsWith('packages/host-drivers-cloud/')) continue
    const text = readFileSync(file, 'utf8')
    for (const spec of extractAstModuleSpecifiers(file, text)) {
      if (
        spec === '@biu/host-drivers-cloud' ||
        spec.startsWith('@biu/host-drivers-cloud/') ||
        spec === 'pg' ||
        spec.startsWith('pg/') ||
        spec === 'ioredis' ||
        spec.startsWith('ioredis/') ||
        spec === '@aws-sdk' ||
        spec.startsWith('@aws-sdk/')
      ) {
        violations.push(`${rel} -> ${spec}`)
      }
    }
  }
  violations.sort()
  assert.deepEqual(
    violations,
    [],
    `Only packages/host-drivers-cloud/** may import @biu/host-drivers-cloud*, pg, ioredis, or @aws-sdk/*:\n${violations.join('\n')}`,
  )
})

const DRIVER_DEP_BANNED_HOST_PACKAGES = new Set([
  'host-account',
  'host-sessions',
  'host-storage',
  'host-observability',
  'host-http',
  'host-hub',
  'host-runtime',
  'host-tools',
  'host-llm',
  'host-exec',
  'host-web',
  'host-lsp',
  'host-mcp',
])

test('source separation (Gate 3): package.json driver dependency ban — no business or shared package may depend on @biu/host-drivers-local or @biu/host-drivers-cloud', () => {
  const violations: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR).sort()) {
    if (!dir.startsWith('core-') && !dir.startsWith('cap-') && !DRIVER_DEP_BANNED_HOST_PACKAGES.has(dir)) {
      continue
    }
    const pkgPath = join(PACKAGES_DIR, dir, 'package.json')
    if (!existsSync(pkgPath)) continue
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const deps = pkg.dependencies ?? {}
    if ('@biu/host-drivers-local' in deps) {
      violations.push(`packages/${dir}/package.json -> dependencies["@biu/host-drivers-local"]`)
    }
    if ('@biu/host-drivers-cloud' in deps) {
      violations.push(`packages/${dir}/package.json -> dependencies["@biu/host-drivers-cloud"]`)
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Business and shared packages must not declare @biu/host-drivers-local or @biu/host-drivers-cloud in package.json dependencies:\n${violations.join('\n')}`,
  )
})

const HOST_STORAGE_FORBIDDEN_IMPL_FILES_RE =
  /^(?:sqlite-.*\.|sqlite\.|biu-migrate\.|biu-schema\.|events-migrate\.|workspace-shards\.|adopt-cas-assets\.|pg-.*\.)(?:ts|mts|js|mjs|cjs)$/

test('source separation (Gate 4): host-storage dialect neutrality — no SQLite/PG exports or implementation files in packages/host-storage', () => {
  const violations: string[] = []
  const hostStoragePkg = JSON.parse(
    readFileSync(join(PACKAGES_DIR, 'host-storage', 'package.json'), 'utf8'),
  ) as {
    exports?: Record<string, unknown>
    dependencies?: Record<string, string>
  }
  const exportsObj = hostStoragePkg.exports ?? {}
  for (const forbiddenExport of ['./sqlite', './sqlite-driver', './migrate', './shards']) {
    if (forbiddenExport in exportsObj) {
      violations.push(`packages/host-storage/package.json -> forbidden export "${forbiddenExport}"`)
    }
  }
  for (const key of Object.keys(exportsObj)) {
    if (key.startsWith('./sqlite') && !['./sqlite', './sqlite-driver'].includes(key)) {
      violations.push(`packages/host-storage/package.json -> forbidden export "${key}"`)
    }
  }

  const hostStorageHostDir = join(PACKAGES_DIR, 'host-storage', 'src', 'host')
  for (const file of walkNonTestSourceFiles(hostStorageHostDir)) {
    const rel = relative(hostStorageHostDir, file).replace(/\\/g, '/')
    const base = rel.split('/').pop() ?? ''
    if (HOST_STORAGE_FORBIDDEN_IMPL_FILES_RE.test(base)) {
      violations.push(`packages/host-storage/src/host/${rel} -> dialect-specific implementation file must live in host-drivers-local or host-drivers-cloud`)
    }
  }

  violations.sort()
  assert.deepEqual(
    violations,
    [],
    `packages/host-storage must remain dialect-neutral (zero SQLite/PG exports or implementation files):\n${violations.join('\n')}`,
  )
})

test('port isolation (Gate 5): packages/core-*, packages/cap-*, and packages/host-sessions must not import @biu/host-account or @biu/host-account/* (use @biu/host-runtime/ports instead)', () => {
  const violations: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR).sort()) {
    if (!dir.startsWith('core-') && !dir.startsWith('cap-') && dir !== 'host-sessions') continue
    for (const file of walkNonTestSourceFiles(join(PACKAGES_DIR, dir, 'src'))) {
      const rel = relative(REPO_ROOT, file).replace(/\\/g, '/')
      const text = readFileSync(file, 'utf8')
      for (const spec of extractAstModuleSpecifiers(file, text)) {
        if (spec === '@biu/host-account' || spec.startsWith('@biu/host-account/')) {
          violations.push(`${rel} -> ${spec}`)
        }
      }
    }
  }
  violations.sort()
  assert.deepEqual(
    violations,
    [],
    `Non-test files in packages/core-*, packages/cap-*, and packages/host-sessions must not import @biu/host-account* (use @biu/host-runtime/ports instead):\n${violations.join('\n')}`,
  )
})

const SQL_DDL_RE =
  /\b(?:CREATE\s+(?:TEMP(?:ORARY)?\s+|VIRTUAL\s+)?TABLE|ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER|DROP\s+TRIGGER)\b/i

test('DDL ownership (Gate 6): only packages/host-drivers-local and packages/host-drivers-cloud may contain SQL DDL', () => {
  const files = [
    ...collectPackagesAndHostNonTestSources(),
    ...walkNonTestSourceFiles(join(REPO_ROOT, 'electron')),
    ...walkNonTestSourceFiles(join(REPO_ROOT, 'web')),
  ]
  const violations: string[] = []
  for (const file of files) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, '/')
    if (
      rel.startsWith('packages/host-drivers-local/') ||
      rel.startsWith('packages/host-drivers-cloud/')
    ) {
      continue
    }
    const text = readFileSync(file, 'utf8')
    if (!SQL_DDL_RE.test(text)) continue
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (SQL_DDL_RE.test(lines[i]!)) {
        violations.push(`${rel}:${i + 1}: ${lines[i]!.trim()}`)
      }
    }
  }
  violations.sort()
  assert.deepEqual(
    violations,
    [],
    `Single Source of Truth: only packages/host-drivers-local/** and packages/host-drivers-cloud/** may own SQL DDL (CREATE/ALTER TABLE, CREATE/DROP INDEX, CREATE VIRTUAL TABLE, CREATE/DROP TRIGGER):\n${violations.join('\n')}`,
  )
})

test('backend core isolation (Gate 7): packages/core-*/src/host/** must not import any @biu/core-* package (use @biu/host-runtime/ports instead)', () => {
  const violations: string[] = []
  for (const dir of readdirSync(PACKAGES_DIR).sort()) {
    if (!dir.startsWith('core-')) continue
    const hostDir = join(PACKAGES_DIR, dir, 'src', 'host')
    for (const file of walkNonTestSourceFiles(hostDir)) {
      const rel = relative(REPO_ROOT, file).replace(/\\/g, '/')
      const text = readFileSync(file, 'utf8')
      for (const spec of extractAstModuleSpecifiers(file, text)) {
        if (spec.startsWith('@biu/core-')) {
          violations.push(`${rel} -> ${spec}`)
        }
      }
    }
  }
  violations.sort()
  assert.deepEqual(
    violations,
    [],
    `Backend packages/core-*/src/host/** must not import any @biu/core-* package (use @biu/host-runtime/ports instead):\n${violations.join('\n')}`,
  )
})

/**
 * Ratchet allowlist for frontend `packages/core-*\/src/web/**` cross-core subpath imports.
 *
 * Excludes self-imports (`@biu/<same-pkg>`) and `@biu/core-pick` (shared cross-app pick primitive).
 * Locked at 6 package pairs / 29 subpaths (27 JS/TS modules + 2 CSS side-effect imports):
 * - core-channels -> core-chat (7), core-editor (1)
 * - core-chat -> core-editor (1)
 * - core-editor -> core-file-system (15)
 * - core-page -> core-editor (3)
 * - core-plugin-system -> core-editor (2)
 *
 * Auto-tightening: adding any new cross-core web import fails Gate 8, and removing an existing
 * import also fails until its allowlist entry is deleted.
 */
const WEB_CORE_TO_CORE_SUBPATH_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  'core-channels': [
    '@biu/core-chat/chat-dock.css',
    '@biu/core-chat/composer-helpers',
    '@biu/core-chat/composer-pick-node',
    '@biu/core-chat/composer-tiptap',
    '@biu/core-chat/composer.css',
    '@biu/core-chat/image-thumbs',
    '@biu/core-chat/markdown',
    '@biu/core-editor/mention',
  ],
  'core-chat': [
    '@biu/core-editor/mention',
  ],
  'core-editor': [
    '@biu/core-file-system/database-ui',
    '@biu/core-file-system/host-source-editor',
    '@biu/core-file-system/mention-markup',
    '@biu/core-file-system/page-read',
    '@biu/core-file-system/person-cell',
    '@biu/core-file-system/record-layouts',
    '@biu/core-file-system/record-prop-host',
    '@biu/core-file-system/record-sandboxes',
    '@biu/core-file-system/record-view-catalog',
    '@biu/core-file-system/sandbox-biu',
    '@biu/core-file-system/sandbox-host-shell',
    '@biu/core-file-system/starred-storage',
    '@biu/core-file-system/toolbar-overflow',
    '@biu/core-file-system/view-catalog',
    '@biu/core-file-system/view-detail-template',
  ],
  'core-page': [
    '@biu/core-editor/page-block-fence',
    '@biu/core-editor/page-blocks-stage',
    '@biu/core-editor/service',
  ],
  'core-plugin-system': [
    '@biu/core-editor/page-block-meta',
    '@biu/core-editor/slash-memory',
  ],
}

test('frontend core isolation ratchet (Gate 8): packages/core-*/src/web/** may not add new cross-core imports and allowlist must stay tight', () => {
  const allowedByPkg = new Map<string, Set<string>>()
  for (const [pkg, specs] of Object.entries(WEB_CORE_TO_CORE_SUBPATH_ALLOWLIST)) {
    const unique = new Set(specs)
    assert.equal(
      unique.size,
      specs.length,
      `Duplicate entries found in WEB_CORE_TO_CORE_SUBPATH_ALLOWLIST[${pkg}]`,
    )
    allowedByPkg.set(pkg, unique)
  }

  const violations: string[] = []
  const usedAllowlistEntries = new Set<string>()

  for (const dir of readdirSync(PACKAGES_DIR).sort()) {
    if (!dir.startsWith('core-')) continue
    const selfPkg = `@biu/${dir}`
    const allowedSpecs = allowedByPkg.get(dir)
    const webDir = join(PACKAGES_DIR, dir, 'src', 'web')
    for (const file of walkNonTestSourceFiles(webDir)) {
      const rel = relative(REPO_ROOT, file).replace(/\\/g, '/')
      const text = readFileSync(file, 'utf8')
      for (const spec of extractAstModuleSpecifiers(file, text)) {
        if (!spec.startsWith('@biu/core-')) continue
        const targetPkg = spec.split('/').slice(0, 2).join('/')
        if (targetPkg === selfPkg || targetPkg === '@biu/core-pick') continue
        if (allowedSpecs?.has(spec)) {
          usedAllowlistEntries.add(`${dir} -> ${spec}`)
        } else {
          violations.push(`${rel} -> ${spec}`)
        }
      }
    }
  }

  violations.sort()
  assert.deepEqual(
    violations,
    [],
    `Found new frontend core -> core cross-package imports outside Gate 8 ratchet allowlist (prefer @biu/web-slots, @biu/types, or @biu/web-client instead):\n${violations.join('\n')}`,
  )

  const staleAllowlist: string[] = []
  for (const [pkg, specs] of Object.entries(WEB_CORE_TO_CORE_SUBPATH_ALLOWLIST)) {
    for (const spec of specs) {
      const key = `${pkg} -> ${spec}`
      if (!usedAllowlistEntries.has(key)) {
        staleAllowlist.push(key)
      }
    }
  }
  staleAllowlist.sort()
  assert.deepEqual(
    staleAllowlist,
    [],
    `Gate 8 ratchet can be tightened — remove unused allowlist entries from WEB_CORE_TO_CORE_SUBPATH_ALLOWLIST:\n${staleAllowlist.join('\n')}`,
  )
})
