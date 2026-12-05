import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { test } from 'vitest'
import {
  findRepoRoot,
  findWorkspacePackageDir,
  packageEntryFile,
  readCordisConfig,
  resolveHostProfile,
  type HostProfile,
} from './index.ts'

const DESKTOP_ONLY_IDS = ['lsp', 'desktop-cloud-link']
const REQUIRED_DRIVER_IDS = ['driver-realtime', 'driver-blob', 'driver-agent-dispatch']

export interface ProfileInjectIssue {
  pluginId: string
  entryFile: string
  missingServices: string[]
}

export interface ProfileInjectClosureReport {
  profile: HostProfile
  checkedPlugins: number
  provided: string[]
  missing: ProfileInjectIssue[]
}

function stripComments(source: string): string {
  // Preserve string & template literals (e.g. `'image/*'`) so `/*` or `//` inside strings never strip code.
  return source.replace(
    /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match) => (match.startsWith('/') ? '' : match),
  )
}

function parseStringArrayLiteral(arrayBody: string): string[] {
  const names: string[] = []
  for (const m of arrayBody.matchAll(/['"]([^'"]+)['"]/g)) {
    if (m[1]) names.push(m[1])
  }
  return names
}

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [base, `${base}.ts`, `${base}.mts`, `${base}.js`, resolve(base, 'index.ts')]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function parseInjectFromSource(source: string): string[] {
  const clean = stripComments(source)
  // Array form: export const inject = ['a', 'b'] as const
  const arrMatch = clean.match(/export\s+const\s+inject\s*(?::[^=]+)?=\s*\[([\s\S]*?)\]/)
  if (arrMatch) return parseStringArrayLiteral(arrMatch[1] ?? '')

  // Object form: export const inject = { required: ['a', 'b'], optional: ['c'] }
  const objMatch = clean.match(/export\s+const\s+inject\s*(?::[^=]+)?=\s*\{([\s\S]*?)\}/)
  if (objMatch) {
    const reqMatch = (objMatch[1] ?? '').match(/required\s*:\s*\[([\s\S]*?)\]/)
    if (reqMatch) return parseStringArrayLiteral(reqMatch[1] ?? '')
  }
  return []
}

function parseReExportedInjectSources(file: string, source: string): string[] {
  const clean = stripComments(source)
  const targets: string[] = []
  for (const m of clean.matchAll(/export\s+\{([^}]+)\}\s+from\s+['"](\.[^'"]+)['"]/g)) {
    const specList = m[1] ?? ''
    if (/\binject\b/.test(specList)) {
      const resolved = resolveLocalModule(file, m[2] ?? '')
      if (resolved) targets.push(resolved)
    }
  }
  for (const m of clean.matchAll(/export\s+\*\s+from\s+['"](\.[^'"]+)['"]/g)) {
    const resolved = resolveLocalModule(file, m[1] ?? '')
    if (resolved) targets.push(resolved)
  }
  return targets
}

function extractPluginInjects(entryFile: string, seen = new Set<string>()): string[] {
  const abs = resolve(entryFile)
  if (seen.has(abs) || !existsSync(abs)) return []
  seen.add(abs)
  const source = readFileSync(abs, 'utf8')
  const direct = parseInjectFromSource(source)
  if (direct.length > 0) return direct
  for (const target of parseReExportedInjectSources(abs, source)) {
    const nested = extractPluginInjects(target, seen)
    if (nested.length > 0) return nested
  }
  return []
}

function parseProvidedServicesFromSource(source: string): string[] {
  const clean = stripComments(source)
  const provided = new Set<string>()
  // Standard Cordis Service subclass: super(ctx, 'serviceName')
  for (const m of clean.matchAll(/\bsuper\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*['"]([A-Za-z_$][\w$-]*)['"]/g)) {
    if (m[1]) provided.add(m[1])
  }
  // Explicit ctx.provide('serviceName', ...)
  for (const m of clean.matchAll(/\.\s*provide\s*\(\s*['"]([A-Za-z_$][\w$-]*)['"]/g)) {
    if (m[1]) provided.add(m[1])
  }
  return [...provided]
}

function collectPluginProvidedServices(
  entryFile: string,
  pkgDir: string,
  otherEntryFiles: Set<string>,
): string[] {
  const provided = new Set<string>()
  const visited = new Set<string>()
  const queue = [resolve(entryFile)]
  const realPkgDir = resolve(pkgDir)

  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current) || !existsSync(current)) continue
    visited.add(current)

    const source = readFileSync(current, 'utf8')
    for (const svc of parseProvidedServicesFromSource(source)) {
      provided.add(svc)
    }

    const clean = stripComments(source)
    for (const m of clean.matchAll(/(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+['"](\.[^'"]+)['"]/g)) {
      const next = resolveLocalModule(current, m[1] ?? '')
      if (!next) continue
      if (otherEntryFiles.has(next)) continue
      if (!next.startsWith(realPkgDir)) continue
      if (!visited.has(next)) queue.push(next)
    }
  }
  return [...provided]
}

/**
 * Inspect `cordis.plugins.json` for a given HostProfile and statically verify that every
 * plugin's `export const inject = [...]` service is provided by at least one plugin in that profile.
 */
export function inspectProfileInjectClosure(
  profile: HostProfile,
  root = findRepoRoot(),
): ProfileInjectClosureReport {
  const config = readCordisConfig(root, { profile })
  const entries = [...(config.host ?? []), ...(config.plugins ?? [])].filter((item) => item.enabled !== false)

  const resolvedEntries: Array<{ id: string; pkgDir: string; entryFile: string }> = []
  for (const entry of entries) {
    if (!entry.package) continue
    const pkgDir = findWorkspacePackageDir(root, entry.package)
    if (!pkgDir) {
      throw new Error(`Profile "${profile}": workspace package not found for plugin "${entry.id}" (${entry.package})`)
    }
    const entryFile = resolve(packageEntryFile(pkgDir, entry.package))
    resolvedEntries.push({ id: entry.id, pkgDir, entryFile })
  }

  const allEntryFiles = new Set(resolvedEntries.map((item) => item.entryFile))
  const provided = new Set<string>()
  const injectMap = new Map<string, { entryFile: string; injects: string[] }>()

  for (const item of resolvedEntries) {
    const others = new Set(allEntryFiles)
    others.delete(item.entryFile)
    for (const svc of collectPluginProvidedServices(item.entryFile, item.pkgDir, others)) {
      provided.add(svc)
    }
    injectMap.set(item.id, {
      entryFile: item.entryFile,
      injects: extractPluginInjects(item.entryFile),
    })
  }

  const missing: ProfileInjectIssue[] = []
  for (const [pluginId, meta] of injectMap) {
    const missingServices = meta.injects.filter((svc) => !provided.has(svc))
    if (missingServices.length > 0) {
      missing.push({
        pluginId,
        entryFile: relative(root, meta.entryFile),
        missingServices,
      })
    }
  }

  return {
    profile,
    checkedPlugins: resolvedEntries.length,
    provided: [...provided].sort(),
    missing,
  }
}

export function verifyProfileInjectClosure(
  profile: HostProfile,
  root = findRepoRoot(),
): ProfileInjectClosureReport {
  const report = inspectProfileInjectClosure(profile, root)
  if (report.missing.length > 0) {
    const details = report.missing
      .map((item) => `  - ${item.pluginId} (${item.entryFile}): missing [${item.missingServices.join(', ')}]`)
      .join('\n')
    assert.fail(`Profile "${profile}" has unsatisfied plugin inject dependencies:\n${details}`)
  }
  return report
}

test('resolveHostProfile respects BIU_PROFILE and falls back to BIU_ONLINE', () => {
  assert.equal(resolveHostProfile({ BIU_PROFILE: 'cloud-worker', BIU_ONLINE: '0' }), 'cloud-worker')
  assert.equal(resolveHostProfile({ BIU_PROFILE: 'cloud-api' }), 'cloud-api')
  assert.equal(resolveHostProfile({ BIU_PROFILE: 'desktop' }), 'desktop')
  assert.equal(resolveHostProfile({ BIU_ONLINE: '0' }), 'desktop')
  assert.equal(resolveHostProfile({ BIU_ONLINE: '1' }), 'cloud-api')
  assert.equal(resolveHostProfile({}), 'all')
})

test('cordis.plugins.json isolates desktop-only plugins from cloud-api and cloud-worker profiles', () => {
  const root = findRepoRoot()
  const desktop = readCordisConfig(root, { profile: 'desktop' })
  const cloudApi = readCordisConfig(root, { profile: 'cloud-api' })
  const cloudWorker = readCordisConfig(root, { profile: 'cloud-worker' })

  const desktopIds = (desktop.host ?? []).map((item) => item.id)
  const cloudApiIds = (cloudApi.host ?? []).map((item) => item.id)
  const cloudWorkerIds = (cloudWorker.host ?? []).map((item) => item.id)

  for (const driverId of REQUIRED_DRIVER_IDS) {
    assert.ok(desktopIds.includes(driverId), `desktop missing ${driverId}`)
    assert.ok(cloudApiIds.includes(driverId), `cloud-api missing ${driverId}`)
    assert.ok(cloudWorkerIds.includes(driverId), `cloud-worker missing ${driverId}`)
  }

  // 驱动必须在 http / account 之前注册，保证所有宿主服务启动时即可通过 Ports 拿到驱动。
  const httpIdx = cloudApiIds.indexOf('http')
  assert.ok(httpIdx >= REQUIRED_DRIVER_IDS.length, 'drivers must load before http')

  for (const desktopId of DESKTOP_ONLY_IDS) {
    assert.ok(desktopIds.includes(desktopId), `desktop profile should include ${desktopId}`)
    assert.ok(!cloudApiIds.includes(desktopId), `cloud-api profile must exclude desktop-only plugin ${desktopId}`)
    assert.ok(!cloudWorkerIds.includes(desktopId), `cloud-worker profile must exclude desktop-only plugin ${desktopId}`)
  }

  assert.ok(cloudApiIds.includes('http'), 'cloud-api must include http')
  assert.ok(!cloudWorkerIds.includes('http'), 'cloud-worker must not open public http listener')
  assert.ok(cloudWorkerIds.includes('agent-loop'), 'cloud-worker must include agent-loop')
  assert.ok(cloudWorkerIds.includes('sandbox'), 'cloud-worker must include sandbox')
})

test('desktop, cloud-api, and cloud-worker profiles satisfy full static inject closure', () => {
  const desktopReport = verifyProfileInjectClosure('desktop')
  assert.ok(desktopReport.checkedPlugins > 0)
  assert.ok(desktopReport.provided.includes('fs'))
  assert.ok(desktopReport.provided.includes('agentDispatch'))
  assert.ok(desktopReport.provided.includes('sandbox'))
  assert.ok(desktopReport.provided.includes('shell'))
  assert.ok(desktopReport.provided.includes('cloudBridge'))

  const cloudApiReport = verifyProfileInjectClosure('cloud-api')
  assert.ok(cloudApiReport.checkedPlugins > 0)
  assert.ok(cloudApiReport.provided.includes('fs'))
  assert.ok(cloudApiReport.provided.includes('agentDispatch'))
  assert.ok(!cloudApiReport.provided.includes('cloudBridge'))
  assert.ok(cloudApiReport.provided.includes('sandbox'))
  assert.ok(cloudApiReport.provided.includes('subprocess'))
  assert.ok(cloudApiReport.provided.includes('shell'))
  assert.ok(cloudApiReport.provided.includes('jobs'))

  const cloudWorkerReport = verifyProfileInjectClosure('cloud-worker')
  assert.ok(cloudWorkerReport.checkedPlugins > 0)
  assert.ok(!cloudWorkerReport.provided.includes('http'))
  assert.ok(cloudWorkerReport.provided.includes('fs'))
  assert.ok(cloudWorkerReport.provided.includes('agentDispatch'))
  assert.ok(!cloudWorkerReport.provided.includes('cloudBridge'))
  assert.ok(cloudWorkerReport.provided.includes('account'))
  assert.ok(cloudWorkerReport.provided.includes('database'))
  assert.ok(cloudWorkerReport.provided.includes('chat'))
  assert.ok(cloudWorkerReport.provided.includes('sandbox'))
  assert.ok(cloudWorkerReport.provided.includes('shell'))
})
