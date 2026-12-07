import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { test } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const PACKAGES_DIR = join(REPO_ROOT, 'packages')

/**
 * Ratchet ceiling for test files under `packages/` that use `readFileSync` to
 * inspect `.ts`/`.tsx` production source files via string/regex matching.
 *
 * Baseline before Track 5 hardening: 131 source-regex test files (139 total `readFileSync` tests).
 * Round 1 lowered ceiling to 108; Round 2 lowered ceiling to 72 (-36 files converted);
 * Round 3 (Wave 6) eradicated all web source-regex tests (0 in `src/web` & `biu-ui`) and lowered
 * the full-repo ceiling to 18 (host fixture/boundary tests only).
 * Lower this number whenever you convert legacy source-regex tests into real behavioral/DOM/unit tests;
 * never raise it.
 */
const MAX_SOURCE_REGEX_TESTS = 18
const MAX_WEB_SOURCE_REGEX_TESTS = 0

function walkTestFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      walkTestFiles(join(dir, entry.name), out)
    } else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

function toPosix(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

/**
 * Returns true when a test file calls `readFileSync` to read `.ts`/`.tsx` source text
 * (excluding static/dynamic `import`/`export` statements so behavioral tests that preload
 * lazy `.tsx` modules and only call `readFileSync` on `.css` or temp JSON/SQLite fixtures
 * are not falsely counted).
 */
function isSourceRegexTestFile(source: string): boolean {
  if (!/\breadFileSync\b/.test(source)) return false
  const body = source
    .replace(/^\s*(?:import|export)\b[\s\S]*?\bfrom\s+['"][^'"]+['"][;\s]*$/gm, '')
    .replace(/^\s*(?:import|export)\b[^;\n]*(?:from\s+['"][^'"]+['"])?[^\n]*$/gm, '')
    .replace(/\bimport\s*\(\s*['"`][^'"`\n]+['"`]\s*\)/g, '')
    .replace(/\bnpx\s+tsx\s+[^\s'"`]+/g, '')
  if (/['"`][^'"`\n]*\.tsx?['"`]/.test(body)) return true
  if (/\breadFileSync\s*\([\s\S]{0,160}(?:import\.meta\.dirname|__dirname|fileURLToPath|resolve\()/.test(body)) {
    return /\.tsx?\b/.test(body)
  }
  return false
}

test('test hygiene: packages/**/*.test.{ts,tsx} source-regex readFileSync count stays at or below ceiling', () => {
  const offenders: string[] = []
  for (const file of walkTestFiles(PACKAGES_DIR)) {
    const text = readFileSync(file, 'utf8')
    if (isSourceRegexTestFile(text)) {
      offenders.push(toPosix(relative(REPO_ROOT, file)))
    }
  }
  offenders.sort()

  const webOffenders = offenders.filter(
    (p) => p.includes('/src/web/') || p.startsWith('packages/biu-ui/') || p.startsWith('packages/web-'),
  )
  assert.ok(
    webOffenders.length <= MAX_WEB_SOURCE_REGEX_TESTS,
    `Web source-regex test count (${webOffenders.length}) exceeded ceiling MAX_WEB_SOURCE_REGEX_TESTS (${MAX_WEB_SOURCE_REGEX_TESTS}).\n` +
      `Frontend tests must not read .ts/.tsx production source files via readFileSync.\n` +
      `Detected web files (${webOffenders.length}):\n${webOffenders.join('\n')}`,
  )

  assert.ok(
    offenders.length <= MAX_SOURCE_REGEX_TESTS,
    `Source-regex test count (${offenders.length}) exceeded ceiling MAX_SOURCE_REGEX_TESTS (${MAX_SOURCE_REGEX_TESTS}).\n` +
      `Write real behavioral/DOM/unit tests instead of reading .ts/.tsx source files with readFileSync.\n` +
      `Detected files (${offenders.length}):\n${offenders.join('\n')}`,
  )
})
