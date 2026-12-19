// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_HOST, maskToken, normalizeHost, readStoredConfig, resolveConfig, updateStoredConfig } from './config.ts'
import { run } from './index.ts'
import { createTestIO, startMockHost, type MockHost } from './test-utils/mock-host.ts'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'biu-cli-config-'))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function writeConfig(value: Record<string, unknown>) {
  mkdirSync(join(home, '.biu'), { recursive: true })
  writeFileSync(join(home, '.biu', 'cli.json'), JSON.stringify(value))
}

describe('resolveConfig', () => {
  it('falls back to the default host with no token', () => {
    const config = resolveConfig({}, {}, home)
    expect(config.host).toBe(DEFAULT_HOST)
    expect(config.token).toBe('')
    expect(config.sources).toEqual({ host: 'default', token: 'none', workspaceId: 'none' })
    expect(config.configPath).toBe(join(home, '.biu', 'cli.json'))
  })

  it('applies flags > env > file precedence per key', () => {
    writeConfig({ host: 'http://file:1', token: 'file-token', workspaceId: 'ws-file' })
    const fromFile = resolveConfig({}, {}, home)
    expect(fromFile).toMatchObject({ host: 'http://file:1', token: 'file-token', workspaceId: 'ws-file' })
    expect(fromFile.sources).toEqual({ host: 'file', token: 'file', workspaceId: 'file' })

    const env = { BIU_URL: 'env-host:2', BIU_TOKEN: 'env-token', BIU_WORKSPACE_ID: 'ws-env' }
    const fromEnv = resolveConfig({}, env, home)
    expect(fromEnv).toMatchObject({ host: 'http://env-host:2', token: 'env-token', workspaceId: 'ws-env' })
    expect(resolveConfig({}, { ...env, BIU_HOST_URL: 'https://primary.example/' }, home).host).toBe('https://primary.example')

    const fromFlags = resolveConfig({ host: 'flag:3', token: 'flag-token', workspace: 'ws-flag' }, env, home)
    expect(fromFlags).toMatchObject({ host: 'http://flag:3', token: 'flag-token', workspaceId: 'ws-flag' })
    expect(fromFlags.sources).toEqual({ host: 'flag', token: 'flag', workspaceId: 'flag' })
  })

  it('honours BIU_CLI_CONFIG and tolerates corrupt files', () => {
    const custom = join(home, 'custom.json')
    writeFileSync(custom, '{not json')
    const config = resolveConfig({}, { BIU_CLI_CONFIG: custom }, home)
    expect(config.configPath).toBe(custom)
    expect(config.stored).toEqual({})
  })

  it('normalizes hosts and masks tokens', () => {
    expect(normalizeHost('localhost:3151/')).toBe('http://localhost:3151')
    expect(normalizeHost('wss://cloud.biu.dev')).toBe('https://cloud.biu.dev')
    expect(maskToken('abcdefghijklmnop')).toBe('abcdef…mnop')
    expect(maskToken('')).toBe('')
  })
})

describe('config persistence', () => {
  it('writes ~/.biu/cli.json with 0600 permissions and removes keys', () => {
    const path = join(home, '.biu', 'cli.json')
    updateStoredConfig(path, { host: 'http://h', token: 'secret' })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(home, '.biu')).mode & 0o777).toBe(0o700)
    expect(readStoredConfig(path)).toMatchObject({ host: 'http://h', token: 'secret' })
    updateStoredConfig(path, {}, ['token'])
    expect(readStoredConfig(path).token).toBeUndefined()
    expect(readStoredConfig(path).host).toBe('http://h')
  })
})

describe('biu login / logout', () => {
  let host: MockHost
  beforeEach(async () => {
    host = await startMockHost({ token: 'tok-login' })
  })
  afterEach(async () => {
    await host.close()
  })

  it('logs in with email/password and persists the session token', async () => {
    const io = createTestIO({ homeDir: home })
    const code = await run(['login', '--host', host.url, '--email', 'ada@biu.dev', '--password', 'pw'], io)
    expect(code).toBe(0)
    const stored = JSON.parse(readFileSync(join(home, '.biu', 'cli.json'), 'utf8'))
    expect(stored).toMatchObject({ host: host.url, token: 'tok-login', workspaceId: 'ws-login', account: { id: 'acc-1', name: 'Ada' } })
    expect(statSync(join(home, '.biu', 'cli.json')).mode & 0o777).toBe(0o600)
    expect(io.out()).toContain('to…')
    expect(io.out()).not.toContain('tok-login')

    // Subsequent commands pick the stored token up automatically.
    const io2 = createTestIO({ homeDir: home })
    expect(await run(['agents', '--json'], io2)).toBe(0)
    expect(host.find('GET', '/api/agents').at(-1)?.headers.authorization).toBe('Bearer tok-login')
    expect(host.find('GET', '/api/agents').at(-1)?.headers['x-biu-workspace-id']).toBe('ws-login')

    const io3 = createTestIO({ homeDir: home })
    expect(await run(['logout'], io3)).toBe(0)
    expect(host.find('POST', '/api/account/logout')).toHaveLength(1)
    expect(readStoredConfig(join(home, '.biu', 'cli.json')).token).toBeUndefined()
  })

  it('verifies --token logins against /api/account/me', async () => {
    const io = createTestIO({ homeDir: home })
    expect(await run(['login', '--host', host.url, '--token', 'tok-login'], io)).toBe(0)
    expect(host.find('GET', '/api/account/me')[0]?.headers.authorization).toBe('Bearer tok-login')

    const bad = createTestIO({ homeDir: home })
    expect(await run(['login', '--host', host.url, '--token', 'nope'], bad)).toBe(1)
    expect(bad.err()).toContain('token rejected')
  })

  it('reports wrong passwords', async () => {
    const io = createTestIO({ homeDir: home })
    expect(await run(['login', '--host', host.url, '--email', 'ada@biu.dev', '--password', 'bad'], io)).toBe(1)
    expect(io.err()).toContain('邮箱或密码错误')
  })

  it('saves just the host when no credentials are given non-interactively', async () => {
    const io = createTestIO({ homeDir: home })
    expect(await run(['login', '--host', 'http://127.0.0.1:3151'], io)).toBe(0)
    expect(readStoredConfig(join(home, '.biu', 'cli.json'))).toMatchObject({ host: 'http://127.0.0.1:3151' })
  })
})
