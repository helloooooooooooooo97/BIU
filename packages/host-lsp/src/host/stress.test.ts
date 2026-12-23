import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as fs from '@biu/host-exec/fs'
import { ObservabilityService } from '@biu/host-observability'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { emitTenantRevoked } from '@biu/host-runtime/tenant-state'
import * as lsp from './index.ts'

const activeDisposers: Array<() => Promise<unknown> | unknown> = []

afterEach(async () => {
  while (activeDisposers.length) {
    const dispose = activeDisposers.pop()!
    await Promise.resolve(dispose()).catch(() => undefined)
  }
})

async function setupLspContext() {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'biu-lsp-stress-'))
  await ctx.plugin(fs, { root })
  const fork = await ctx.plugin(lsp)
  activeDisposers.push(() => fork.dispose())
  await ctx.fs.write('sample.ts', 'const x = 1\nconst y = 2\n')
  return { ctx, root, fork }
}

function fakeLspScript(mode: 'echo' | 'hang-hover' | 'hang-init' | 'crash-on-hover' | 'bad-json' | 'noisy-stderr' | 'rpc-error' | 'garbage-stdout') {
  return `
    const mode = ${JSON.stringify(mode)};
    let buf = Buffer.alloc(0);
    function send(obj) {
      const payload = JSON.stringify(obj);
      process.stdout.write('Content-Length: ' + Buffer.byteLength(payload) + '\\r\\n\\r\\n' + payload);
    }
    if (mode === 'noisy-stderr') {
      const chunk = 'E'.repeat(16384);
      for (let i = 0; i < 16; i++) process.stderr.write(chunk);
    }
    process.stdin.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const end = buf.indexOf('\\r\\n\\r\\n');
        if (end < 0) return;
        const header = buf.subarray(0, end).toString('utf8');
        const m = header.match(/Content-Length:\\s*(\\d+)/i);
        if (!m) return;
        const len = Number(m[1]);
        if (buf.length < end + 4 + len) return;
        const body = buf.subarray(end + 4, end + 4 + len).toString('utf8');
        buf = buf.subarray(end + 4 + len);
        const msg = JSON.parse(body);
        if (msg.method === 'initialize') {
          if (mode === 'hang-init') return;
          send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
        } else if (msg.method === 'textDocument/hover') {
          if (mode === 'hang-hover') return;
          if (mode === 'crash-on-hover') process.exit(42);
          if (mode === 'bad-json') {
            const bad = '{not valid json';
            process.stdout.write('Content-Length: ' + Buffer.byteLength(bad) + '\\r\\n\\r\\n' + bad);
            setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { contents: [{ value: 'recovered' }] } }), 10);
            return;
          }
          if (mode === 'garbage-stdout') {
            process.stdout.write('X-Bad-Header: foo\\r\\n\\r\\n');
            send({ jsonrpc: '2.0', id: msg.id, result: { contents: [{ value: 'after-garbage' }] } });
            return;
          }
          if (mode === 'rpc-error') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method failed' } });
            return;
          }
          send({ jsonrpc: '2.0', id: msg.id, result: { contents: [{ value: 'hover:' + msg.id }] } });
        }
      }
    });
  `
}

describe('host-lsp stress & stability', () => {
  test('does not crash process on non-existent binary (ENOENT) and rejects cleanly', async () => {
    const { ctx } = await setupLspContext()
    await expect(ctx.lsp.start('definitely-nonexistent-lsp-binary-xyz-99999', [])).rejects.toThrow()
    expect(ctx.lsp.getGaugeStats().activeProcesses).toBe(0)
  })

  test('pending RPC map stays at 0 after 200 sequential/concurrent hover requests (no leak)', async () => {
    const { ctx } = await setupLspContext()
    await ctx.lsp.start(process.execPath, ['-e', fakeLspScript('echo')])

    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) => ctx.lsp.hover('sample.ts', i % 2, 0)),
    )
    expect(results).toHaveLength(200)
    expect(ctx.lsp.getGaugeStats().pendingRpc).toBe(0)
    expect(ctx.lsp.getGaugeStats().activeProcesses).toBe(1)
  })

  test('times out hanging RPC and cleans pending map entry', async () => {
    const prev = process.env.BIU_LSP_RPC_TIMEOUT_MS
    try {
      const { ctx } = await setupLspContext()
      await ctx.lsp.start(process.execPath, ['-e', fakeLspScript('hang-hover')])
      process.env.BIU_LSP_RPC_TIMEOUT_MS = '120'
      await expect(ctx.lsp.hover('sample.ts', 0, 0)).rejects.toThrow(/timeout/i)
      expect(ctx.lsp.getGaugeStats().pendingRpc).toBe(0)
    } finally {
      if (prev === undefined) delete process.env.BIU_LSP_RPC_TIMEOUT_MS
      else process.env.BIU_LSP_RPC_TIMEOUT_MS = prev
    }
  })

  test('kills orphan child process when initialize times out', async () => {
    const prev = process.env.BIU_LSP_RPC_TIMEOUT_MS
    process.env.BIU_LSP_RPC_TIMEOUT_MS = '120'
    try {
      const { ctx } = await setupLspContext()
      await expect(ctx.lsp.start(process.execPath, ['-e', fakeLspScript('hang-init')])).rejects.toThrow(/timeout/i)
      expect(ctx.lsp.getGaugeStats().activeProcesses).toBe(0)
      expect(ctx.lsp.getGaugeStats().pendingRpc).toBe(0)
    } finally {
      if (prev === undefined) delete process.env.BIU_LSP_RPC_TIMEOUT_MS
      else process.env.BIU_LSP_RPC_TIMEOUT_MS = prev
    }
  })

  test('rejects in-flight RPCs cleanly when LSP server crashes mid-request and falls back afterwards', async () => {
    const { ctx } = await setupLspContext()
    await ctx.lsp.start(process.execPath, ['-e', fakeLspScript('crash-on-hover')])
    await expect(ctx.lsp.hover('sample.ts', 0, 0)).rejects.toThrow(/exit|closed/i)
    expect(ctx.lsp.getGaugeStats().pendingRpc).toBe(0)
    expect(ctx.lsp.getGaugeStats().activeProcesses).toBe(0)
    // Subsequent hover falls back cleanly instead of hanging on a dead child
    const fallback = (await ctx.lsp.hover('sample.ts', 1, 0)) as { fallback?: boolean; contents: Array<{ value: string }> }
    expect(fallback.fallback).toBe(true)
    expect(fallback.contents[0]?.value).toBe('const y = 2')
  })

  test('survives malformed JSON-RPC, bad headers, RPC error responses, and 256KB stderr flood without crashing or deadlocking', async () => {
    const { ctx } = await setupLspContext()

    await ctx.lsp.start(process.execPath, ['-e', fakeLspScript('noisy-stderr')])
    const noisy = (await ctx.lsp.hover('sample.ts', 0, 0)) as { contents: Array<{ value: string }> }
    expect(noisy.contents[0]?.value).toMatch(/^hover:/)

    await ctx.lsp.start(process.execPath, ['-e', fakeLspScript('bad-json')])
    const recovered = (await ctx.lsp.hover('sample.ts', 0, 0)) as { contents: Array<{ value: string }> }
    expect(recovered.contents[0]?.value).toBe('recovered')

    await ctx.lsp.start(process.execPath, ['-e', fakeLspScript('garbage-stdout')])
    const afterGarbage = (await ctx.lsp.hover('sample.ts', 0, 0)) as { contents: Array<{ value: string }> }
    expect(afterGarbage.contents[0]?.value).toBe('after-garbage')

    await ctx.lsp.start(process.execPath, ['-e', fakeLspScript('rpc-error')])
    await expect(ctx.lsp.hover('sample.ts', 0, 0)).rejects.toThrow(/method failed/)
    expect(ctx.lsp.getGaugeStats().pendingRpc).toBe(0)
  })

  test('cleans up LSP child processes on tenant/revoked and fork.dispose(), and reports observability gauge', async () => {
    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    await ctx.plugin(tools)
    const root = await mkdtemp(join(tmpdir(), 'biu-lsp-obs-'))
    await ctx.plugin(fs, { root })
    const fork = await ctx.plugin(lsp)
    activeDisposers.push(() => fork.dispose())

    await runWithAccount('acc-1', () =>
      runWithRequestWorkspace('ws-1', () =>
        ctx.lsp.start(process.execPath, ['-e', fakeLspScript('echo')]),
      ),
    )
    expect(ctx.lsp.getGaugeStats().activeProcesses).toBe(1)

    // Verify observability gauge is registered
    const prom = await obs.renderPrometheusMetrics()
    expect(prom).toContain('lsp')

    emitTenantRevoked(ctx, { accountId: 'acc-1', workspaceId: 'ws-1' })
    expect(ctx.lsp.getGaugeStats().activeProcesses).toBe(0)
    expect(ctx.lsp.getGaugeStats().sessions).toBe(0)

    // Also verify fork.dispose() kills running LSP child processes
    const lspService = ctx.lsp
    await lspService.start(process.execPath, ['-e', fakeLspScript('echo')])
    expect(lspService.getGaugeStats().activeProcesses).toBe(1)
    await fork.dispose()
    expect(lspService.getGaugeStats().activeProcesses).toBe(0)
  })
})
