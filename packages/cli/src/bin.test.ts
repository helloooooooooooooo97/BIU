// @vitest-environment node
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startMockHost, type MockHost } from './test-utils/mock-host.ts'

const BIN = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', 'bin', 'biu.mjs')

let host: MockHost
let home: string

beforeAll(async () => {
  host = await startMockHost()
  home = mkdtempSync(join(tmpdir(), 'biu-cli-bin-'))
})

afterAll(async () => {
  await host.close()
  rmSync(home, { recursive: true, force: true })
})

function runBin(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, HOME: home, BIU_CLI_FROM_SOURCE: '1', NO_COLOR: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.on('error', reject)
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }))
  })
}

describe('bin/biu.mjs', () => {
  it('prints version and help from the TypeScript sources', async () => {
    const version = await runBin(['--version'])
    expect(version.code).toBe(0)
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/)
    const help = await runBin(['--help'])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('Agent Client Protocol')
  }, 20_000)

  it('runs a headless prompt end-to-end against a live host', async () => {
    const res = await runBin(['-p', 'end to end'], { BIU_HOST_URL: host.url })
    expect(res.stderr).toBe('')
    expect(res.code).toBe(0)
    expect(res.stdout).toBe('Done: 3 pages.\n')
  }, 20_000)

  it('exits non-zero with a clear message for usage errors', async () => {
    const res = await runBin(['read'])
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('missing <path>')
  }, 20_000)
})
