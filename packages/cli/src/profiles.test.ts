// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_HOST,
  defaultProfileName,
  readCliConfigFile,
  readDesktopRuntime,
  readStoredConfig,
  resolveConfig,
  saveProfile,
  setActiveProfile,
} from './config.ts'
import { run } from './index.ts'
import { createTestIO, startMockHost, type MockHost } from './test-utils/mock-host.ts'

let home: string
let cliPath: string
let runtimePath: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'biu-cli-profiles-'))
  cliPath = join(home, '.biu', 'cli.json')
  runtimePath = join(home, '.biu', 'desktop-runtime.json')
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

/** A pid that certainly belonged to a process that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''])
  return child.pid ?? 0x7ffffffe
}

describe('profile naming', () => {
  it('names loopback hosts "local" and others by hostname', () => {
    expect(defaultProfileName('http://127.0.0.1:3141')).toBe('local')
    expect(defaultProfileName('localhost:3151')).toBe('local')
    expect(defaultProfileName('https://biu.example.com/')).toBe('biu.example.com')
    expect(defaultProfileName('wss://Cloud.BIU.dev')).toBe('cloud.biu.dev')
  })
})

describe('cli.json profiles format', () => {
  it('reads legacy flat files as one active profile without rewriting them', () => {
    writeJson(cliPath, { host: 'https://biu.example.com', token: 'legacy-tok', workspaceId: 'ws-legacy' })
    const before = readFileSync(cliPath, 'utf8')
    const file = readCliConfigFile(cliPath)
    expect(file.legacy).toBe(true)
    expect(file.activeProfile).toBe('biu.example.com')
    expect(file.profiles['biu.example.com']).toMatchObject({ token: 'legacy-tok', workspaceId: 'ws-legacy' })
    const config = resolveConfig({}, {}, home)
    expect(config).toMatchObject({ host: 'https://biu.example.com', token: 'legacy-tok', profile: 'biu.example.com' })
    expect(readFileSync(cliPath, 'utf8')).toBe(before)
  })

  it('migrates legacy files on first write, keeping a flat mirror of the active profile for older CLIs', () => {
    writeJson(cliPath, { host: 'http://127.0.0.1:3141', token: 'old-local' })
    saveProfile(cliPath, 'cloud', { host: 'https://cloud.biu.dev', token: 'cloud-tok' }, { activate: true })
    const raw = JSON.parse(readFileSync(cliPath, 'utf8'))
    expect(raw).toMatchObject({
      version: 2,
      activeProfile: 'cloud',
      host: 'https://cloud.biu.dev',
      token: 'cloud-tok',
      profiles: {
        local: { host: 'http://127.0.0.1:3141', token: 'old-local' },
        cloud: { host: 'https://cloud.biu.dev', token: 'cloud-tok' },
      },
    })
    expect(statSync(cliPath).mode & 0o777).toBe(0o600)

    // Switching to auto drops the flat mirror but keeps every profile.
    setActiveProfile(cliPath, undefined)
    const auto = JSON.parse(readFileSync(cliPath, 'utf8'))
    expect(auto.activeProfile).toBeUndefined()
    expect(auto.token).toBeUndefined()
    expect(Object.keys(auto.profiles).sort()).toEqual(['cloud', 'local'])
    expect(readStoredConfig(cliPath)).toEqual({})
  })

  it('rejects the reserved/invalid profile names', () => {
    expect(() => saveProfile(cliPath, 'auto', { host: 'http://h' })).toThrow(/invalid profile name/)
    expect(() => saveProfile(cliPath, '../etc', { host: 'http://h' })).toThrow(/invalid profile name/)
    expect(() => setActiveProfile(cliPath, 'nope')).toThrow(/unknown profile/)
  })
})

describe('resolveConfig with profiles and desktop runtime', () => {
  beforeEach(() => {
    saveProfile(cliPath, 'local', { host: 'http://127.0.0.1:3141', token: 'local-tok', workspaceId: 'ws-local' })
    saveProfile(cliPath, 'cloud', { host: 'https://cloud.biu.dev', token: 'cloud-tok', workspaceId: 'ws-cloud' }, { activate: true })
  })

  it('uses the active profile, --profile and BIU_CLI_PROFILE overrides', () => {
    expect(resolveConfig({}, {}, home)).toMatchObject({ host: 'https://cloud.biu.dev', token: 'cloud-tok', profile: 'cloud', profileSource: 'file' })
    expect(resolveConfig({ profile: 'local' }, {}, home)).toMatchObject({ host: 'http://127.0.0.1:3141', token: 'local-tok', profileSource: 'flag' })
    expect(resolveConfig({}, { BIU_CLI_PROFILE: 'local' }, home)).toMatchObject({ token: 'local-tok', profileSource: 'env' })
    const missing = resolveConfig({ profile: 'staging' }, {}, home)
    expect(missing.profileMissing).toBe(true)
    expect(missing.token).toBe('')
  })

  it('flags and env still win per key over the profile', () => {
    const config = resolveConfig({ workspace: 'ws-flag' }, { BIU_TOKEN: 'env-tok' }, home)
    expect(config).toMatchObject({ host: 'https://cloud.biu.dev', token: 'env-tok', workspaceId: 'ws-flag' })
    expect(config.sources).toEqual({ host: 'file', token: 'env', workspaceId: 'flag' })
  })

  it('never sends a profile token to a different host; picks the profile saved for that host instead', () => {
    const toLocal = resolveConfig({ host: '127.0.0.1:3141' }, {}, home)
    expect(toLocal).toMatchObject({ host: 'http://127.0.0.1:3141', token: 'local-tok', workspaceId: 'ws-local', profile: 'local' })
    const unknown = resolveConfig({}, { BIU_HOST_URL: 'https://evil.example' }, home)
    expect(unknown).toMatchObject({ host: 'https://evil.example', token: '', workspaceId: '', profile: '' })
    expect(unknown.sources.token).toBe('none')
  })

  it('auto-discovers a live desktop runtime only when no saved host applies', () => {
    writeJson(runtimePath, { pid: process.pid, host: 'http://127.0.0.1:3151', port: 3151, updatedAt: 1 })
    // Active cloud profile still wins over discovery.
    expect(resolveConfig({}, {}, home).host).toBe('https://cloud.biu.dev')

    setActiveProfile(cliPath, undefined)
    const auto = resolveConfig({}, {}, home)
    expect(auto).toMatchObject({ host: 'http://127.0.0.1:3151', token: '', profile: '' })
    expect(auto.sources.host).toBe('desktop-runtime')
    expect(auto.runtime).toMatchObject({ pid: process.pid, host: 'http://127.0.0.1:3151' })

    // A saved profile for the discovered host contributes its token.
    saveProfile(cliPath, 'desk', { host: 'http://127.0.0.1:3151', token: 'desk-tok' })
    setActiveProfile(cliPath, undefined)
    expect(resolveConfig({}, {}, home)).toMatchObject({ host: 'http://127.0.0.1:3151', token: 'desk-tok', profile: 'desk' })
    expect(resolveConfig({}, {}, home).sources.host).toBe('desktop-runtime')
  })

  it('ignores stale (dead pid), malformed or non-http desktop runtime files', () => {
    setActiveProfile(cliPath, undefined)
    writeJson(runtimePath, { pid: deadPid(), host: 'http://127.0.0.1:3151' })
    expect(resolveConfig({}, {}, home)).toMatchObject({ host: DEFAULT_HOST, runtime: null })
    expect(resolveConfig({}, {}, home).sources.host).toBe('default')
    writeJson(runtimePath, { pid: process.pid, host: 'file:///etc/passwd' })
    expect(readDesktopRuntime(runtimePath)).toBeNull()
    writeFileSync(runtimePath, '{oops')
    expect(readDesktopRuntime(runtimePath)).toBeNull()
    expect(readDesktopRuntime(runtimePath.replace('.json', '-missing.json'))).toBeNull()
    // BIU_CLI_RUNTIME_FILE override
    const custom = join(home, 'rt.json')
    writeJson(custom, { pid: process.pid, host: 'http://127.0.0.1:4000' })
    expect(resolveConfig({}, { BIU_CLI_RUNTIME_FILE: custom }, home).host).toBe('http://127.0.0.1:4000')
    expect(readDesktopRuntime(custom, () => false)).toBeNull()
  })
})

describe('biu login / profiles / use / logout', () => {
  let local: MockHost
  let cloud: MockHost
  beforeEach(async () => {
    local = await startMockHost({ token: 'tok-login' })
    cloud = await startMockHost({ token: 'tok-cloud' })
  })
  afterEach(async () => {
    await local.close()
    await cloud.close()
  })

  it('saves named profiles without clobbering, lists them, switches and logs out per profile', async () => {
    const io1 = createTestIO({ homeDir: home })
    expect(await run(['login', '--host', local.url, '--email', 'ada@biu.dev', '--password', 'pw'], io1)).toBe(0)
    expect(io1.out()).toContain('saved profile local (active)')
    const io2 = createTestIO({ homeDir: home })
    expect(await run(['login', '--host', cloud.url, '--token', 'tok-cloud', '--profile', 'cloud'], io2)).toBe(0)

    let file = readCliConfigFile(cliPath)
    expect(file.activeProfile).toBe('cloud')
    expect(file.profiles.local).toMatchObject({ host: local.url, token: 'tok-login', workspaceId: 'ws-login' })
    expect(file.profiles.cloud).toMatchObject({ host: cloud.url, token: 'tok-cloud' })

    // `biu profiles` masks tokens and marks the active profile.
    const list = createTestIO({ homeDir: home })
    expect(await run(['profiles'], list)).toBe(0)
    expect(list.out()).toMatch(/\*\s+cloud/)
    expect(list.out()).toContain('local')
    expect(list.out()).not.toContain('tok-login')
    expect(list.out()).not.toContain('tok-cloud')
    expect(list.out()).toContain('desktop runtime  (not running)')
    const listJson = createTestIO({ homeDir: home })
    expect(await run(['profiles', '--json'], listJson)).toBe(0)
    const parsed = JSON.parse(listJson.out())
    expect(parsed.activeProfile).toBe('cloud')
    expect(parsed.profiles.map((p: { name: string; active: boolean }) => [p.name, p.active])).toEqual([
      ['cloud', true],
      ['local', false],
    ])
    expect(JSON.stringify(parsed)).not.toContain('tok-login')

    // Active profile drives requests; --profile overrides for one command only.
    expect(await run(['agents', '--json'], createTestIO({ homeDir: home }))).toBe(0)
    expect(cloud.find('GET', '/api/agents').at(-1)?.headers.authorization).toBe('Bearer tok-cloud')
    expect(await run(['--profile', 'local', 'agents', '--json'], createTestIO({ homeDir: home }))).toBe(0)
    expect(local.find('GET', '/api/agents').at(-1)?.headers.authorization).toBe('Bearer tok-login')
    expect(local.find('GET', '/api/agents').at(-1)?.headers['x-biu-workspace-id']).toBe('ws-login')
    expect(readCliConfigFile(cliPath).activeProfile).toBe('cloud')

    const unknown = createTestIO({ homeDir: home })
    expect(await run(['--profile', 'staging', 'agents'], unknown)).toBe(2)
    expect(unknown.err()).toContain('unknown profile "staging"')

    // biu use
    const use = createTestIO({ homeDir: home })
    expect(await run(['use', 'local'], use)).toBe(0)
    expect(use.out()).toContain('active profile local')
    expect(readCliConfigFile(cliPath).activeProfile).toBe('local')
    const bad = createTestIO({ homeDir: home })
    expect(await run(['use', 'nope'], bad)).toBe(2)
    expect(bad.err()).toContain('unknown profile "nope"')

    // biu logout only clears the active profile's token.
    const out = createTestIO({ homeDir: home })
    expect(await run(['logout'], out)).toBe(0)
    expect(local.find('POST', '/api/account/logout')).toHaveLength(1)
    file = readCliConfigFile(cliPath)
    expect(file.profiles.local?.token).toBeUndefined()
    expect(file.profiles.local?.host).toBe(local.url)
    expect(file.profiles.cloud?.token).toBe('tok-cloud')

    // biu logout --profile cloud targets a non-active profile.
    expect(await run(['logout', '--profile', 'cloud'], createTestIO({ homeDir: home }))).toBe(0)
    expect(cloud.find('POST', '/api/account/logout')).toHaveLength(1)
    expect(readCliConfigFile(cliPath).profiles.cloud?.token).toBeUndefined()
    expect(readCliConfigFile(cliPath).activeProfile).toBe('local')
  })

  it('re-login to an existing profile host keeps its name; re-pointing a profile drops stale credentials', async () => {
    saveProfile(cliPath, 'work', { host: local.url, token: 'tok-login', workspaceId: 'ws-old' }, { activate: true })
    expect(await run(['login', '--host', local.url, '--token', 'tok-login'], createTestIO({ homeDir: home }))).toBe(0)
    expect(Object.keys(readCliConfigFile(cliPath).profiles)).toEqual(['work'])
    expect(readCliConfigFile(cliPath).profiles.work?.workspaceId).toBe('ws-old')

    expect(await run(['login', '--host', 'http://127.0.0.1:9', '--profile', 'work'], createTestIO({ homeDir: home }))).toBe(0)
    const work = readCliConfigFile(cliPath).profiles.work
    expect(work).toMatchObject({ host: 'http://127.0.0.1:9' })
    expect(work?.token).toBeUndefined()
    expect(work?.workspaceId).toBeUndefined()
  })

  it('biu use --auto / use local follow the running desktop runtime', async () => {
    saveProfile(cliPath, 'cloud', { host: cloud.url, token: 'tok-cloud' }, { activate: true })
    writeJson(runtimePath, { pid: process.pid, host: local.url, port: Number(new URL(local.url).port), updatedAt: Date.now() })

    const auto = createTestIO({ homeDir: home })
    expect(await run(['use', '--auto'], auto)).toBe(0)
    expect(auto.out()).toContain(`desktop runtime ${local.url} (pid ${process.pid})`)
    expect(readCliConfigFile(cliPath).activeProfile).toBeUndefined()
    expect(resolveConfig({}, {}, home)).toMatchObject({ host: local.url, sources: { host: 'desktop-runtime' } })

    const useLocal = createTestIO({ homeDir: home })
    expect(await run(['use', 'local'], useLocal)).toBe(0)
    expect(useLocal.out()).toContain(`active profile local → ${local.url}`)
    const file = readCliConfigFile(cliPath)
    expect(file.activeProfile).toBe('local')
    expect(file.profiles.local).toEqual({ savedAt: expect.any(Number) })
    expect(file.profiles.cloud?.token).toBe('tok-cloud')
    expect(resolveConfig({}, {}, home).sources.host).toBe('desktop-runtime')

    // `biu login --email` with no --host logs into the discovered desktop host, saved as "local".
    expect(await run(['login', '--email', 'ada@biu.dev', '--password', 'pw'], createTestIO({ homeDir: home }))).toBe(0)
    expect(readCliConfigFile(cliPath).profiles.local).toMatchObject({ host: local.url, token: 'tok-login' })
  })

  it('biu doctor shows the profile and desktop-runtime sources', async () => {
    writeJson(runtimePath, { pid: process.pid, host: local.url })
    const io = createTestIO({ homeDir: home, env: { BIU_TOKEN: 'tok-login' } })
    expect(await run(['doctor'], io)).toBe(0)
    expect(io.out()).toContain(`${local.url} [desktop-runtime]`)
    expect(io.out()).toMatch(/profile\s+\(none — auto\)/)
    expect(io.out()).toContain(`(pid ${process.pid}, ${runtimePath})`)

    const json = createTestIO({ homeDir: home, env: { BIU_TOKEN: 'tok-login' } })
    expect(await run(['doctor', '--json'], json)).toBe(0)
    const report = JSON.parse(json.out())
    expect(report.config.sources.host).toBe('desktop-runtime')
    expect(report.config.desktopRuntime).toMatchObject({ host: local.url, pid: process.pid })
    expect(json.out()).not.toContain('tok-login')
  })

  it('gives clear desktop-runtime auth guidance on profiles, 401 errors, doctor and host-only login', async () => {
    writeJson(runtimePath, { pid: process.pid, host: local.url, port: Number(new URL(local.url).port), updatedAt: Date.now() })

    const profilesIo = createTestIO({ homeDir: home })
    expect(await run(['profiles'], profilesIo)).toBe(0)
    expect(profilesIo.out()).toContain('desktop runtime only provides host URL')
    expect(profilesIo.out()).toContain('desktop runtime shares host only')
    expect(profilesIo.out()).toContain(`biu login --host ${local.url} --email <you>`)

    const profilesJson = createTestIO({ homeDir: home })
    expect(await run(['profiles', '--json'], profilesJson)).toBe(0)
    expect(JSON.parse(profilesJson.out()).effective).toMatchObject({
      host: local.url,
      source: 'desktop-runtime',
      hasToken: false,
    })

    // 401 against auto-discovered desktop host explains that discovery carries no token.
    const readIo = createTestIO({ homeDir: home })
    expect(await run(['read', '/agents/a1'], readIo)).toBe(1)
    expect(readIo.err()).toContain('401')
    expect(readIo.err()).toContain('provides the host URL only')
    expect(readIo.err()).toContain(`biu login --host ${local.url} --email <you>`)

    // doctor reports actionable desktop-runtime guidance when unauthenticated.
    const doctorIo = createTestIO({ homeDir: home })
    await run(['doctor'], doctorIo)
    expect(doctorIo.out()).toContain('provides the host URL only')

    // Host-only login against the live desktop runtime warns that no token was saved.
    const loginIo = createTestIO({ homeDir: home })
    expect(await run(['login', '--host', local.url], loginIo)).toBe(0)
    expect(loginIo.out()).toContain('no token saved (desktop runtime shares host URL only')

    // A rejected saved token shows the refresh hint instead of the missing-token hint.
    const badTokIo = createTestIO({ homeDir: home, env: { BIU_TOKEN: 'expired-tok' } })
    expect(await run(['read', '/agents/a1'], badTokIo)).toBe(1)
    expect(badTokIo.err()).toContain('was rejected (401)')
    expect(badTokIo.err()).toContain('refresh it')
  })
})
