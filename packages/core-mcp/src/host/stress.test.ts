import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import { ObservabilityService } from '@biu/host-observability'
import * as mcp from './index.ts'

const disposers: Array<() => Promise<unknown> | unknown> = []
const tempDirs: string[] = []

afterEach(async () => {
  while (disposers.length) {
    const d = disposers.pop()!
    await Promise.resolve(d()).catch(() => undefined)
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForPidExit(pid: number, maxMs = 1500): Promise<boolean> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !isPidAlive(pid)
}

function fakeMcpServerScript(pidFile: string, mode: 'hang-init' | 'hang-list-tools' | 'slow-init') {
  return `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    const mode = ${JSON.stringify(mode)};
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          if (mode === 'hang-init') continue;
          const reply = () => process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion || '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'fake-mcp', version: '1.0.0' },
            },
          }) + '\\n');
          if (mode === 'slow-init') setTimeout(reply, 120);
          else reply();
        } else if (msg.method === 'tools/list') {
          if (mode === 'hang-list-tools') continue;
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }) + '\\n');
        }
      }
    });
  `
}

describe('core-mcp stress & process leak prevention', () => {
  test('kills stdio child process when initialize times out (no orphan)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'biu-mcp-stress-'))
    tempDirs.push(dir)
    const pidFile = join(dir, 'child.pid')
    const prevHome = process.env.BIU_HOME
    const prevTimeout = process.env.BIU_MCP_TIMEOUT
    process.env.BIU_HOME = dir
    process.env.BIU_MCP_TIMEOUT = '150'
    try {
      const ctx = new Context()
      await ctx.plugin(tools)
      const fork = await ctx.plugin(mcp)
      disposers.push(() => fork.dispose())

      await expect(
        ctx.mcp.upsert({
          id: 'hang-init',
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', fakeMcpServerScript(pidFile, 'hang-init')],
          enabled: true,
        }),
      ).rejects.toThrow()

      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      expect(Number.isInteger(pid) && pid > 0).toBe(true)
      expect(await waitForPidExit(pid)).toBe(true)
    } finally {
      if (prevHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevHome
      if (prevTimeout === undefined) delete process.env.BIU_MCP_TIMEOUT
      else process.env.BIU_MCP_TIMEOUT = prevTimeout
    }
  })

  test('kills stdio child process when listTools times out after initialize succeeds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'biu-mcp-list-'))
    tempDirs.push(dir)
    const pidFile = join(dir, 'child.pid')
    const prevHome = process.env.BIU_HOME
    const prevTimeout = process.env.BIU_MCP_TIMEOUT
    process.env.BIU_HOME = dir
    process.env.BIU_MCP_TIMEOUT = '150'
    try {
      const ctx = new Context()
      await ctx.plugin(tools)
      const fork = await ctx.plugin(mcp)
      disposers.push(() => fork.dispose())

      await expect(
        ctx.mcp.upsert({
          id: 'hang-list',
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', fakeMcpServerScript(pidFile, 'hang-list-tools')],
          enabled: true,
        }),
      ).rejects.toThrow()

      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      expect(Number.isInteger(pid) && pid > 0).toBe(true)
      expect(await waitForPidExit(pid)).toBe(true)
    } finally {
      if (prevHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevHome
      if (prevTimeout === undefined) delete process.env.BIU_MCP_TIMEOUT
      else process.env.BIU_MCP_TIMEOUT = prevTimeout
    }
  })

  test('disconnect/remove during in-flight connect closes the newly opened child process and reports gauge stats', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'biu-mcp-race-'))
    tempDirs.push(dir)
    const pidFile = join(dir, 'child.pid')
    const prevHome = process.env.BIU_HOME
    const prevTimeout = process.env.BIU_MCP_TIMEOUT
    process.env.BIU_HOME = dir
    process.env.BIU_MCP_TIMEOUT = '3000'
    try {
      const ctx = new Context()
      const obs = new ObservabilityService(ctx)
      await ctx.plugin(tools)
      const fork = await ctx.plugin(mcp)
      disposers.push(() => fork.dispose())

      await ctx.mcp.upsert({
        id: 'slow-srv',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', fakeMcpServerScript(pidFile, 'slow-init')],
        enabled: false,
      })

      // Fire 10 concurrent connects (deduplicated) then remove mid-handshake
      const connects = Array.from({ length: 10 }, () => ctx.mcp.connect('slow-srv').catch((e) => ({ err: String(e) })))
      await new Promise((r) => setTimeout(r, 40))
      const promMid = await obs.renderPrometheusMetrics()
      expect(promMid).toContain('mcp')

      await ctx.mcp.remove('slow-srv')
      await Promise.all(connects)

      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      expect(Number.isInteger(pid) && pid > 0).toBe(true)
      expect(await waitForPidExit(pid)).toBe(true)
    } finally {
      if (prevHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevHome
      if (prevTimeout === undefined) delete process.env.BIU_MCP_TIMEOUT
      else process.env.BIU_MCP_TIMEOUT = prevTimeout
    }
  })
})
