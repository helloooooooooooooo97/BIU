import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { test } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const PACKAGES_DIR = join(REPO_ROOT, 'packages')
const WEB_DIR = join(REPO_ROOT, 'web')
const DIST_DIR = join(REPO_ROOT, 'dist')
const REQUIRED_LOCALES = ['zh-CN', 'en-US'] as const
const LOCALE_EXTS = ['.ts', '.json'] as const
const MAX_PUBLIC_I18N_GZIP_KB = 5
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/

type LocaleExt = (typeof LOCALE_EXTS)[number]

interface LocaleDirEntry {
  dir: string
  relDir: string
  files: Partial<Record<(typeof REQUIRED_LOCALES)[number], { file: string; ext: LocaleExt }>>
  ambiguous: string[]
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue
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

function findLocaleDirs(dir: string, out: LocaleDirEntry[] = []): LocaleDirEntry[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '__fixtures__' ||
      entry.name === '__tests__' ||
      entry.name.startsWith('.')
    ) {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.name === 'locales') {
      const files: LocaleDirEntry['files'] = {}
      const ambiguous: string[] = []
      for (const locale of REQUIRED_LOCALES) {
        const matches: Array<{ file: string; ext: LocaleExt }> = []
        for (const ext of LOCALE_EXTS) {
          const candidate = join(full, `${locale}${ext}`)
          if (existsSync(candidate)) matches.push({ file: candidate, ext })
        }
        if (matches.length === 1) {
          files[locale] = matches[0]
        } else if (matches.length > 1) {
          files[locale] = matches[0]
          ambiguous.push(
            `${toPosix(relative(REPO_ROOT, full))}: both ${matches.map((m) => `${locale}${m.ext}`).join(' and ')} exist`,
          )
        }
      }
      if (Object.keys(files).length > 0) {
        out.push({
          dir: full,
          relDir: toPosix(relative(REPO_ROOT, full)),
          files,
          ambiguous,
        })
      }
      continue
    }
    findLocaleDirs(full, out)
  }
  return out
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

async function loadLocaleDictionary(file: string, ext: LocaleExt): Promise<Record<string, unknown>> {
  if (ext === '.json') {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    assert.ok(isPlainObject(parsed), `${toPosix(relative(REPO_ROOT, file))}: JSON root must be a plain object`)
    return parsed
  }
  const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>
  const candidate = mod.default ?? mod.messages ?? mod.zhCN ?? mod.enUS
  assert.ok(
    isPlainObject(candidate),
    `${toPosix(relative(REPO_ROOT, file))}: module must export a plain message object as default (or named messages/zhCN/enUS)`,
  )
  return candidate
}

function flattenAndValidateDictionary(
  dict: Record<string, unknown>,
  relFile: string,
  prefix = '',
  out: Record<string, string> = {},
  errors: string[] = [],
): { flat: Record<string, string>; errors: string[] } {
  for (const [rawKey, value] of Object.entries(dict)) {
    const key = prefix ? `${prefix}.${rawKey}` : rawKey
    if (typeof value === 'string') {
      if (key in out) {
        errors.push(`${relFile}: duplicate flattened key "${key}"`)
      }
      if (value.trim().length === 0) {
        errors.push(`${relFile}: empty string value for key "${key}"`)
      }
      out[key] = value
    } else if (isPlainObject(value)) {
      if (Object.keys(value).length === 0) {
        errors.push(`${relFile}: empty nested object at key "${key}"`)
      }
      flattenAndValidateDictionary(value, relFile, key, out, errors)
    } else {
      errors.push(`${relFile}: non-string leaf value at key "${key}" (got ${Array.isArray(value) ? 'array' : typeof value})`)
    }
  }
  return { flat: out, errors }
}

function matchBrace(s: string, start: number): number {
  let depth = 0
  for (let i = start; i < s.length; i += 1) {
    if (s[i] === '{') depth += 1
    else if (s[i] === '}' && --depth === 0) return i
  }
  return -1
}

function parseBranches(body: string): { branches: Map<string, string>; error?: string } {
  const branches = new Map<string, string>()
  let i = 0
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) i += 1
    if (i >= body.length) break
    const kStart = i
    while (i < body.length && body[i] !== '{' && !/\s/.test(body[i])) i += 1
    const key = body.slice(kStart, i)
    while (i < body.length && /\s/.test(body[i])) i += 1
    if (body[i] !== '{') {
      return { branches, error: `expected '{' after branch selector "${key}"` }
    }
    const end = matchBrace(body, i)
    if (end === -1) {
      return { branches, error: `unclosed '{' in branch "${key}"` }
    }
    if (!key) {
      return { branches, error: 'missing branch selector before \'{\'' }
    }
    branches.set(key, body.slice(i + 1, end))
    i = end + 1
  }
  if (branches.size === 0) {
    return { branches, error: 'no branches found' }
  }
  return { branches }
}

function extractPlaceholders(template: string): { vars: Set<string>; errors: string[] } {
  const vars = new Set<string>()
  const errors: string[] = []

  const scan = (text: string) => {
    let i = 0
    while (i < text.length) {
      const ch = text[i]
      if (ch === '}') {
        errors.push(`unexpected closing '}' at index ${i}`)
        i += 1
        continue
      }
      if (ch !== '{') {
        i += 1
        continue
      }
      const close = matchBrace(text, i)
      if (close === -1) {
        errors.push(`unclosed '{' at index ${i}`)
        return
      }
      const expr = text.slice(i + 1, close)
      const trimmed = expr.trim()
      if (!trimmed) {
        errors.push(`empty placeholder '{}' at index ${i}`)
        i = close + 1
        continue
      }
      const c1 = expr.indexOf(',')
      if (c1 === -1) {
        if (IDENTIFIER_RE.test(trimmed)) {
          vars.add(trimmed)
        } else if (!trimmed.includes(':') && !trimmed.includes('"') && !trimmed.includes("'")) {
          errors.push(`invalid placeholder "{${expr}}"`)
        }
      } else {
        const varName = expr.slice(0, c1).trim()
        const rest = expr.slice(c1 + 1)
        const c2 = rest.indexOf(',')
        const kind = c2 === -1 ? '' : rest.slice(0, c2).trim()
        if (IDENTIFIER_RE.test(varName)) {
          if (kind === 'plural' || kind === 'select') {
            vars.add(varName)
            const body = rest.slice(c2 + 1)
            const parsed = parseBranches(body)
            if (parsed.error) {
              errors.push(`malformed ${kind} placeholder for "${varName}": ${parsed.error}`)
            } else {
              if (!parsed.branches.has('other')) {
                errors.push(`${kind} placeholder for "${varName}" is missing required "other" branch`)
              }
              for (const branchText of parsed.branches.values()) {
                scan(branchText)
              }
            }
          } else if (!trimmed.includes(':') && !trimmed.includes('"') && !trimmed.includes("'")) {
            errors.push(`unsupported placeholder format "${kind || rest.trim()}" for "${varName}"`)
          }
        }
      }
      i = close + 1
    }
  }

  scan(template)
  return { vars, errors }
}

const IMPORT_SPEC_RE = /(?:from|import)\s+['"]([^'"]+)['"]/g
const ALL_IMPORT_SPEC_RE = /(?:from|import)\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

function extractImportSpecs(text: string, includeDynamic = false): string[] {
  const re = includeDynamic ? ALL_IMPORT_SPEC_RE : IMPORT_SPEC_RE
  const specs: string[] = []
  let m: RegExpExecArray | null
  re.lastIndex = 0
  while ((m = re.exec(text))) {
    const spec = m[1] ?? m[2]
    if (spec) specs.push(spec)
  }
  return specs
}

test('i18n placeholder parser self-check: detects simple, ICU plural/select, nested, and malformed placeholders', () => {
  const simple = extractPlaceholders('接口 {path} 返回 HTTP {status}')
  assert.deepEqual(simple.errors, [])
  assert.deepEqual([...simple.vars].sort(), ['path', 'status'])

  const plural = extractPlaceholders('{count, plural, =0 {No items in {space}} one {# item in {space}} other {# items in {space}}}')
  assert.deepEqual(plural.errors, [])
  assert.deepEqual([...plural.vars].sort(), ['count', 'space'])

  const unclosed = extractPlaceholders('Hello {name')
  assert.ok(unclosed.errors.length > 0)

  const missingOther = extractPlaceholders('{count, plural, one {# item}}')
  assert.ok(missingOther.errors.some((e) => e.includes('other')))
})

test('i18n locales: every locales/ dir has matching zh-CN & en-US files with 100% key parity, non-empty strings, placeholder parity, and valid registration', async () => {
  const localeDirs = [
    ...findLocaleDirs(PACKAGES_DIR),
    ...findLocaleDirs(WEB_DIR),
  ].sort((a, b) => a.relDir.localeCompare(b.relDir))
  assert.ok(
    localeDirs.length > 0,
    'Expected at least one locales/ directory under packages/ (e.g. packages/public-i18n/src/locales)',
  )

  const violations: string[] = []

  for (const entry of localeDirs) {
    violations.push(...entry.ambiguous)
    const zh = entry.files['zh-CN']
    const en = entry.files['en-US']
    if (!zh || !en) {
      const missing = REQUIRED_LOCALES.filter((l) => !entry.files[l])
      violations.push(`${entry.relDir}: missing locale file(s): ${missing.join(', ')}`)
      continue
    }
    if (zh.ext !== en.ext) {
      violations.push(`${entry.relDir}: extension mismatch (zh-CN${zh.ext} vs en-US${en.ext})`)
    }

    // If a locales/index.ts registrar exists, verify it registers both zh-CN and en-US
    const indexPath = join(entry.dir, 'index.ts')
    if (existsSync(indexPath)) {
      const idxRel = toPosix(relative(REPO_ROOT, indexPath))
      const idxText = readFileSync(indexPath, 'utf8')
      const hasRegister = /\b(?:registerNamespace|registerMessages|registerSyncNamespace)\s*\(/.test(idxText)
      if (!hasRegister) {
        violations.push(`${idxRel}: locales/index.ts does not call registerNamespace / registerMessages / registerSyncNamespace`)
      }
      if (!idxText.includes('zh-CN') || !idxText.includes('en-US')) {
        violations.push(`${idxRel}: locales/index.ts must wire both 'zh-CN' and 'en-US'`)
      }
    }

    const zhRel = toPosix(relative(REPO_ROOT, zh.file))
    const enRel = toPosix(relative(REPO_ROOT, en.file))
    const zhDict = await loadLocaleDictionary(zh.file, zh.ext)
    const enDict = await loadLocaleDictionary(en.file, en.ext)

    const zhRes = flattenAndValidateDictionary(zhDict, zhRel)
    const enRes = flattenAndValidateDictionary(enDict, enRel)
    violations.push(...zhRes.errors, ...enRes.errors)

    const zhKeys = Object.keys(zhRes.flat).sort()
    const enKeys = Object.keys(enRes.flat).sort()
    if (zhKeys.length === 0) violations.push(`${zhRel}: dictionary is empty`)
    if (enKeys.length === 0) violations.push(`${enRel}: dictionary is empty`)

    const zhKeySet = new Set(zhKeys)
    const enKeySet = new Set(enKeys)

    const missingInEn = zhKeys.filter((k) => !enKeySet.has(k))
    const extraInEn = enKeys.filter((k) => !zhKeySet.has(k))
    if (missingInEn.length > 0) {
      violations.push(`${enRel}: missing ${missingInEn.length} key(s) present in zh-CN: ${missingInEn.join(', ')}`)
    }
    if (extraInEn.length > 0) {
      violations.push(`${enRel}: ${extraInEn.length} orphan key(s) absent from zh-CN: ${extraInEn.join(', ')}`)
    }

    for (const key of zhKeys) {
      if (!enKeySet.has(key)) continue
      const zhPh = extractPlaceholders(zhRes.flat[key])
      const enPh = extractPlaceholders(enRes.flat[key])
      for (const err of zhPh.errors) {
        violations.push(`${zhRel} [${key}]: ${err}`)
      }
      for (const err of enPh.errors) {
        violations.push(`${enRel} [${key}]: ${err}`)
      }
      const zhVars = [...zhPh.vars].sort()
      const enVars = [...enPh.vars].sort()
      if (zhVars.join(',') !== enVars.join(',')) {
        violations.push(
          `${entry.relDir} [${key}]: placeholder mismatch — zh-CN has {${zhVars.join(', ')}} vs en-US has {${enVars.join(', ')}}`,
        )
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found i18n locale parity / placeholder violations:\n${violations.join('\n')}`,
  )
})

test('i18n error-code alignment: every ACCOUNT_ERROR_CODES entry exists in @biu/public-i18n errors locales', async () => {
  const accountCodesPath = join(PACKAGES_DIR, 'host-account', 'src', 'host', 'error-codes.ts')
  if (!existsSync(accountCodesPath)) return
  const accountMod = (await import(pathToFileURL(accountCodesPath).href)) as {
    ACCOUNT_ERROR_CODES?: Record<string, string>
  }
  const codes = Object.values(accountMod.ACCOUNT_ERROR_CODES ?? {})
  assert.ok(codes.length > 0, 'Expected ACCOUNT_ERROR_CODES to be non-empty')

  const zhErrors = await loadLocaleDictionary(join(PACKAGES_DIR, 'public-i18n', 'src', 'locales', 'zh-CN.ts'), '.ts')
  const enErrors = await loadLocaleDictionary(join(PACKAGES_DIR, 'public-i18n', 'src', 'locales', 'en-US.ts'), '.ts')
  const missing: string[] = []
  for (const code of codes) {
    if (typeof zhErrors[code] !== 'string') missing.push(`zh-CN missing ${code}`)
    if (typeof enErrors[code] !== 'string') missing.push(`en-US missing ${code}`)
  }
  assert.deepEqual(
    missing,
    [],
    `ACCOUNT_ERROR_CODES out of sync with packages/public-i18n/src/locales:\n${missing.join('\n')}`,
  )
})

test('i18n layering & bundle hygiene: @biu/public-i18n stays isomorphic, zero-dep, lazy-split, and non-React on host', () => {
  const pkgRoot = join(PACKAGES_DIR, 'public-i18n')
  const pkgJsonPath = join(pkgRoot, 'package.json')
  assert.ok(existsSync(pkgJsonPath), 'packages/public-i18n/package.json must exist')
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    name?: string
    sideEffects?: boolean
    dependencies?: Record<string, string>
    exports?: Record<string, unknown>
  }

  assert.equal(pkg.name, '@biu/public-i18n')
  assert.equal(pkg.sideEffects, false, '@biu/public-i18n must set "sideEffects": false for tree-shaking')
  assert.deepEqual(
    Object.keys(pkg.dependencies ?? {}),
    [],
    '@biu/public-i18n must have zero runtime dependencies',
  )
  assert.ok(pkg.exports?.['.'], '@biu/public-i18n must export "."')
  assert.ok(pkg.exports?.['./react'], '@biu/public-i18n must export "./react" separately')
  assert.notEqual(pkg.exports['.'], pkg.exports['./react'], 'Root export "." must stay separate from "./react"')

  const violations: string[] = []
  const coreEntryFiles = new Set(['index.ts', 'store.ts', 'format.ts', 'types.ts'])

  for (const file of walkSourceFiles(join(pkgRoot, 'src'))) {
    const rel = toPosix(relative(REPO_ROOT, file))
    const base = rel.split('/').pop() ?? ''
    const text = readFileSync(file, 'utf8')
    const staticSpecs = extractImportSpecs(text, false)
    const allSpecs = extractImportSpecs(text, true)

    // Non-react files must remain isomorphic (no React, no Node built-ins)
    if (base !== 'react.ts' && base !== 'react.tsx') {
      for (const spec of allSpecs) {
        if (spec === 'react' || spec.startsWith('react/') || spec === 'react-dom' || spec.startsWith('react-dom/')) {
          violations.push(`${rel}: non-React module imports "${spec}" (breaks host-* isolation)`)
        }
        if (spec.startsWith('node:')) {
          violations.push(`${rel}: isomorphic public-i18n module imports Node built-in "${spec}"`)
        }
      }
    }

    // Core runtime must not statically import locale dictionaries (keeps entry bundle lean)
    if (coreEntryFiles.has(base)) {
      for (const spec of staticSpecs) {
        if (spec.includes('/locales/') || spec.startsWith('./locales/')) {
          violations.push(`${rel}: core module statically imports locale dictionary "${spec}" (use dynamic import())`)
        }
      }
    }
  }

  // Host packages must never import @biu/public-i18n/react
  for (const dir of readdirSync(PACKAGES_DIR)) {
    const hostRoot = dir.startsWith('host-') ? join(PACKAGES_DIR, dir, 'src') : join(PACKAGES_DIR, dir, 'src', 'host')
    for (const file of walkSourceFiles(hostRoot)) {
      const text = readFileSync(file, 'utf8')
      for (const spec of extractImportSpecs(text, true)) {
        if (spec === '@biu/public-i18n/react' || spec.startsWith('@biu/public-i18n/react/')) {
          violations.push(`${toPosix(relative(REPO_ROOT, file))}: host code imports "${spec}"`)
        }
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found @biu/public-i18n layering / entry-bundle violations:\n${violations.join('\n')}`,
  )

  // If Vite build output exists, also verify the built i18n runtime chunk stays lean
  const assetsDir = join(DIST_DIR, 'assets')
  if (existsSync(assetsDir)) {
    const i18nChunks = readdirSync(assetsDir).filter((f) => /^i18n-[^.]+\.js$/.test(f))
    for (const chunk of i18nChunks) {
      const gzKb = gzipSync(readFileSync(join(assetsDir, chunk))).length / 1024
      assert.ok(
        gzKb <= MAX_PUBLIC_I18N_GZIP_KB,
        `Built @biu/public-i18n chunk "${chunk}" (${gzKb.toFixed(2)} kB gzip) exceeds ${MAX_PUBLIC_I18N_GZIP_KB} kB gzip budget`,
      )
    }
  }
})
