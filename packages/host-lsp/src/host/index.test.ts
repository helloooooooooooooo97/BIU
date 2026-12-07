import { mkdtemp } from 'node:fs/promises'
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
