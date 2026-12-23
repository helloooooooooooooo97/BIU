import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as fs from '@biu/host-exec/fs'
import * as lsp from './index.ts'

test('lsp_hover falls back to the line when no server is started', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'cordis-lsp-'))
  await ctx.plugin(fs, { root })
  await ctx.plugin(lsp)
  await ctx.fs.write('a.ts', 'hello\nworld')
  const hover = (await ctx.tools.invoke('lsp_hover', { path: 'a.ts', line: 1 })) as { fallback: boolean; contents: Array<{ value: string }> }
  assert.equal(hover.fallback, true)
  assert.equal(hover.contents[0]?.value, 'world')
})

test('lsp_start checks RuntimePolicy.allowHostProcess across cloud profiles', async () => {
  const prevProfile = process.env.BIU_PROFILE
  const prevOnline = process.env.BIU_ONLINE
  try {
    const ctx = new Context()
    await ctx.plugin(tools)
    const root = await mkdtemp(join(tmpdir(), 'cordis-lsp-policy-'))
    await ctx.plugin(fs, { root })
    await ctx.plugin(lsp)

    delete process.env.BIU_ONLINE
    process.env.BIU_PROFILE = 'cloud-api'
    assert.throws(() => ctx.lsp.start('/bin/sh', ['-c', 'echo nope']), /disabled in cloud runtime/)

    process.env.BIU_PROFILE = 'cloud-worker'
    assert.throws(() => ctx.lsp.start('/bin/sh', ['-c', 'echo nope']), /disabled in cloud runtime/)

    delete process.env.BIU_PROFILE
    process.env.BIU_ONLINE = '1'
    assert.throws(() => ctx.lsp.start('/bin/sh', ['-c', 'echo nope']), /disabled in cloud runtime/)
  } finally {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test.skipIf(process.platform === 'win32')(
  'StdioLsp sanitizes child env and kills detached process group grandchildren on stop()',
  async () => {
    const prevUv = process.env.UV_THREADPOOL_SIZE
    const prevNodeOpts = process.env.NODE_OPTIONS
    process.env.UV_THREADPOOL_SIZE = '16'
    process.env.NODE_OPTIONS = '--preserve-symlinks'
    const root = await mkdtemp(join(tmpdir(), 'cordis-lsp-pgid-'))
    const infoFile = join(root, 'lsp-info.json')
    try {
      const ctx = new Context()
      await ctx.plugin(tools)
      await ctx.plugin(fs, { root })
      await ctx.plugin(lsp)

      const script = `
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(infoFile)}, JSON.stringify({
          grandchildPid: grandchild.pid,
          uv: process.env.UV_THREADPOOL_SIZE ?? null,
          nodeOptions: process.env.NODE_OPTIONS ?? null,
          vitestMaxWorkers: process.env.VITEST_MAX_WORKERS ?? null,
        }));
        let buf = Buffer.alloc(0);
        process.stdin.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          const end = buf.indexOf('\\r\\n\\r\\n');
          if (end < 0) return;
          const len = Number(buf.subarray(0, end).toString('utf8').match(/Content-Length:\\s*(\\d+)/i)[1]);
          if (buf.length < end + 4 + len) return;
          const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString('utf8'));
          buf = buf.subarray(end + 4 + len);
          if (msg.method === 'initialize') {
            const payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
            process.stdout.write('Content-Length: ' + Buffer.byteLength(payload) + '\\r\\n\\r\\n' + payload);
          }
        });
      `
      await ctx.lsp.start(process.execPath, ['-e', script])
      const info = JSON.parse(await readFile(infoFile, 'utf8')) as {
        grandchildPid: number
        uv: string | null
        nodeOptions: string | null
        vitestMaxWorkers: string | null
      }
      assert.equal(info.uv, '4')
      assert.equal(info.nodeOptions, null)
      assert.ok(info.vitestMaxWorkers === '1' || info.vitestMaxWorkers === '2')
      process.kill(info.grandchildPid, 0)

      ctx.lsp.stop()

      let dead = false
      for (let i = 0; i < 40; i += 1) {
        try {
          process.kill(info.grandchildPid, 0)
          await new Promise((r) => setTimeout(r, 50))
        } catch {
          dead = true
          break
        }
      }
      assert.equal(dead, true, `LSP grandchild pid ${info.grandchildPid} should be terminated with process group`)
    } finally {
      if (prevUv === undefined) delete process.env.UV_THREADPOOL_SIZE
      else process.env.UV_THREADPOOL_SIZE = prevUv
      if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = prevNodeOpts
      await rm(root, { recursive: true, force: true })
    }
  },
)
