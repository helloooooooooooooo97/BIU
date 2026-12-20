import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import { runWithToolProgress } from '@biu/host-tools'

test('invoke missing tool fails; unregister drops the name', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await assert.rejects(() => ctx.tools.invoke('gone'), /unknown tool: gone/)

  const fiber = ctx.plugin({
    inject: ['tools'],
    apply: (c) =>
      c.tools.register({
        name: 'ping',
        description: 'ping',
        parameters: { type: 'object', properties: {} },
        execute: () => 'pong',
      }),
  })
  await fiber
  assert.equal(await ctx.tools.invoke('ping'), 'pong')
  await fiber.dispose()
  await assert.rejects(() => ctx.tools.invoke('ping'), /unknown tool: ping/)
})

test('execution mode defaults to exclusive and can depend on arguments', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'safe',
    description: 'safe',
    parameters: { type: 'object', properties: {} },
    execution: 'parallel',
    execute: () => 'ok',
  })
  ctx.tools.register({
    name: 'dynamic',
    description: 'dynamic',
    parameters: { type: 'object', properties: {} },
    execution: (args) => (args.readOnly === true ? 'parallel' : 'exclusive'),
    execute: () => 'ok',
  })

  assert.equal(ctx.tools.executionMode('safe'), 'parallel')
  assert.equal(ctx.tools.executionMode('dynamic', { readOnly: true }), 'parallel')
  assert.equal(ctx.tools.executionMode('dynamic', { readOnly: false }), 'exclusive')
  assert.equal(ctx.tools.executionMode('gone'), 'exclusive')
})

test('pre-execute waterfall can deny a call', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'boom',
    description: 'boom',
    parameters: { type: 'object', properties: {} },
    execute: () => 'nope',
  })
  ctx.on('tools/pre-execute', (req, next) => ({ ...next(), deny: 'denied: boom' }))
  await assert.rejects(() => ctx.tools.invoke('boom'), /denied: boom/)
})

test('guard can deny before execute', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'boom',
    description: 'boom',
    parameters: { type: 'object', properties: {} },
    execute: () => 'nope',
  })
  ctx.tools.guard((req) => ({ ...req, deny: 'denied: boom' }))
  await assert.rejects(() => ctx.tools.invoke('boom'), /denied: boom/)
})

test('minimal mode only exposes bash and str_replace_editor', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  for (const name of ['bash', 'str_replace_editor', 'fs_read', 'fs_write']) {
    ctx.tools.register({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute: () => name,
    })
  }
  assert.deepEqual(ctx.tools.names().sort(), ['bash', 'fs_read', 'fs_write', 'str_replace_editor'])
  ctx.tools.setMode('minimal')
  assert.equal(ctx.tools.getMode(), 'minimal')
  assert.deepEqual(ctx.tools.names().sort(), ['bash', 'str_replace_editor'])
  assert.deepEqual(
    ctx.tools.schemas().map((item) => item.function.name).sort(),
    ['bash', 'str_replace_editor'],
  )
  assert.equal(await ctx.tools.invoke('bash'), 'bash')
  await assert.rejects(() => ctx.tools.invoke('fs_read'), /not available in minimal mode/)
})

test('catalog lists all tools; extraTools temporarily unlocks minimal', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  for (const name of ['bash', 'str_replace_editor', 'fs_read']) {
    ctx.tools.register({
      name,
      description: `${name} desc`,
      parameters: { type: 'object', properties: {} },
      execute: () => name,
    })
  }
  ctx.tools.setMode('minimal')
  assert.deepEqual(
    ctx.tools.catalog().map((item) => item.name),
    ['bash', 'fs_read', 'str_replace_editor'],
  )
  await assert.rejects(() => ctx.tools.invoke('fs_read'), /not available in minimal mode/)
  await tools.runWithExtraTools(['fs_read'], async () => {
    assert.deepEqual(ctx.tools.names().sort(), ['bash', 'fs_read', 'str_replace_editor'])
    assert.equal(await ctx.tools.invoke('fs_read'), 'fs_read')
  })
  await assert.rejects(() => ctx.tools.invoke('fs_read'), /not available in minimal mode/)
})

test('store tools appear in standard mode', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'bash',
    description: 'bash',
    parameters: { type: 'object', properties: {} },
    execute: () => 'bash',
  })
  tools.runWithToolOrigin('store', () => {
    ctx.tools.register({
      name: 'store_ping',
      description: 'store ping',
      parameters: { type: 'object', properties: {} },
      execute: () => 'pong',
    })
  })
  assert.equal(ctx.tools.originOf('store_ping'), 'store')
  ctx.tools.setMode('minimal')
  assert.equal(ctx.tools.names().includes('store_ping'), false)
  ctx.tools.setMode('standard')
  assert.equal(ctx.tools.names().includes('store_ping'), true)
  assert.equal(await ctx.tools.invoke('store_ping'), 'pong')
  ctx.tools.setMode('minimal')
  await assert.rejects(() => ctx.tools.invoke('store_ping'), /not available in minimal mode/)
})

test('file mode only exposes filesystem db tools', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  for (const name of ['bash', 'str_replace_editor', 'db_list', 'db_read', 'fs_read']) {
    ctx.tools.register({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute: () => name,
    })
  }
  ctx.tools.setMode('file')
  assert.equal(ctx.tools.getMode(), 'file')
  assert.deepEqual(ctx.tools.names().sort(), ['db_list', 'db_read'])
  assert.equal(await ctx.tools.invoke('db_list'), 'db_list')
  await assert.rejects(() => ctx.tools.invoke('bash'), /not available in file mode/)
  await assert.rejects(() => ctx.tools.invoke('fs_read'), /not available in file mode/)
  await tools.runWithExtraTools(['fs_read'], async () => {
    await assert.rejects(() => ctx.tools.invoke('fs_read'), /not available in file mode/)
  })
})

test('file mode blocks workbench_open terminal targets while allowing file/page targets', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'workbench_open',
    description: 'open workbench window',
    parameters: {
      type: 'object',
      required: ['target'],
      properties: { target: { type: ['string', 'object'] } },
    },
    execute: (args) => ({ opened: args.target }),
  })
  ctx.tools.setMode('file')
  assert.deepEqual(await ctx.tools.invoke('workbench_open', { target: '/pages/p1' }), { opened: '/pages/p1' })
  assert.deepEqual(await ctx.tools.invoke('workbench_open', { target: { kind: 'record', path: '/pages/p1' } }), {
    opened: { kind: 'record', path: '/pages/p1' },
  })
  await assert.rejects(() => ctx.tools.invoke('workbench_open', { target: 'terminal' }), /File Mode/)
  await assert.rejects(() => ctx.tools.invoke('workbench_open', { target: 'terminal::t1' }), /File Mode/)
  await assert.rejects(
    () => ctx.tools.invoke('workbench_open', { target: { kind: 'terminal', command: 'echo pwn' } }),
    /File Mode/,
  )
  await tools.runWithToolPolicy({ mode: 'file' }, async () => {
    assert.equal(tools.currentToolMode(), 'file')
    await assert.rejects(
      () => ctx.tools.invoke('workbench_open', { target: { kind: 'terminal' } }),
      /File Mode/,
    )
  })
  assert.equal(tools.currentToolMode(), undefined)
})

test('invoke rejects promptly when aborted during a hung execute', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'hang',
    description: 'hang',
    parameters: { type: 'object', properties: {} },
    execute: () => new Promise(() => undefined),
  })
  const ac = new AbortController()
  const pending = ctx.tools.invoke('hang', {}, ac.signal)
  await new Promise((resolve) => setTimeout(resolve, 20))
  ac.abort()
  await assert.rejects(() => pending, /cancelled/)
})

test('report is ignored unless invoke is wrapped with progress', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'tick',
    description: 'tick',
    parameters: { type: 'object', properties: {} },
    execute: () => {
      ctx.tools.report({ n: 1 })
      ctx.tools.report({ n: 2 })
      return { n: 3 }
    },
  })
  const seen: string[] = []
  ctx.tools.report('outside')
  const result = await runWithToolProgress((detail) => seen.push(detail), () => ctx.tools.invoke('tick'))
  assert.deepEqual(result, { n: 3 })
  assert.deepEqual(seen, ['{"n":1}', '{"n":2}'])
})

test('annotate appends to catalog and schemas and unregisters', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'db_content',
    description: '正文',
    parameters: { type: 'object', properties: {} },
    execute: () => 'ok',
  })
  const fiber = ctx.plugin({
    inject: ['tools'],
    apply: (c) => {
      c.tools.annotate('db_content', '围栏只写附件指针')
      c.tools.annotate('db_doc', '先挂着')
    },
  })
  await fiber
  const content = ctx.tools.schemas().find((item) => item.function.name === 'db_content')
  assert.equal(content?.function.description, '正文 围栏只写附件指针')
  assert.equal(ctx.tools.catalog().find((item) => item.name === 'db_content')?.description, '正文 围栏只写附件指针')
  ctx.tools.register({
    name: 'db_doc',
    description: '文档',
    parameters: { type: 'object', properties: {} },
    execute: () => 'ok',
  })
  assert.equal(
    ctx.tools.schemas().find((item) => item.function.name === 'db_doc')?.function.description,
    '文档 先挂着',
  )
  await fiber.dispose()
  assert.equal(
    ctx.tools.schemas().find((item) => item.function.name === 'db_content')?.function.description,
    '正文',
  )
  assert.equal(ctx.tools.schemas().find((item) => item.function.name === 'db_doc')?.function.description, '文档')
})

test('invoke strictly validates required, unknown, enum, and primitive argument types', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'db_update',
    description: '更新属性',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        fields: { type: 'object' },
        scope: { type: 'string', enum: ['personal', 'workspace'] },
        limit: { type: 'number' },
      },
      required: ['path', 'fields'],
    },
    execute: (args) => args,
  })
  const schema = ctx.tools.schemas().find((item) => item.function.name === 'db_update')?.function.parameters as Record<string, unknown>
  assert.equal(schema?.additionalProperties, false)

  await assert.rejects(
    () => ctx.tools.invoke('db_update', { path: '/pages/p1' }),
    /missing required argument "fields"/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_update', { path: '/pages/p1', fields: { title: 'a' }, markdown: '# body' }),
    /unknown argument\(s\) for db_update: markdown/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_update', { path: '/pages/p1', fields: { title: 'a' }, scope: 'public' }),
    /invalid argument "scope"/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_update', { path: '/pages/p1', fields: { title: 'a' }, limit: 'ten' as unknown as number }),
    /invalid argument "limit"/,
  )
  const ok = await ctx.tools.invoke('db_update', { path: '/pages/p1', fields: { title: 'a' }, scope: 'workspace', limit: 10 })
  assert.deepEqual(ok, { path: '/pages/p1', fields: { title: 'a' }, scope: 'workspace', limit: 10 })
})

test('Chinese tool names are sanitized for OpenAI-style APIs', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: '查天气',
    description: '查天气',
    parameters: { type: 'object', properties: {} },
    execute: () => 'ok',
  })
  const [name] = ctx.tools.names()
  assert.match(String(name), /^tool_[a-f0-9]{8}$/)
  assert.equal(ctx.tools.schemas()[0]?.function.name, name)
  assert.equal(await ctx.tools.invoke('查天气'), 'ok')
  assert.equal(await ctx.tools.invoke(name!), 'ok')
})

test('isReadOnly decouples security annotations from executionMode and validateToolArgs checks nested items', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  ctx.tools.register({
    name: 'slow_readonly',
    description: 'serial read-only',
    execution: 'exclusive',
    annotations: { readOnly: true, idempotent: true },
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'array', items: { type: 'integer' } },
        nested: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
      },
    },
    execute: (args) => args,
  })
  ctx.tools.register({
    name: 'fast_write',
    description: 'parallel write',
    execution: 'parallel',
    annotations: { readOnly: false, destructive: true },
    parameters: { type: 'object', properties: {} },
    execute: () => 'ok',
  })

  assert.equal(ctx.tools.executionMode('slow_readonly'), 'exclusive')
  assert.equal(ctx.tools.isReadOnly('slow_readonly'), true)
  assert.equal(ctx.tools.executionMode('fast_write'), 'parallel')
  assert.equal(ctx.tools.isReadOnly('fast_write'), false)

  await assert.rejects(
    () => ctx.tools.invoke('slow_readonly', { range: [1, 'two' as unknown as number] }),
    /invalid argument "range\[1\]"/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('slow_readonly', { nested: {} }),
    /missing required argument "nested\.id"/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('slow_readonly', { nested: { id: 'ok', extra: 1 } }),
    /unknown argument\(s\) at "nested"/,
  )
  assert.deepEqual(await ctx.tools.invoke('slow_readonly', { range: [1, 10], nested: { id: 'ok' } }), {
    range: [1, 10],
    nested: { id: 'ok' },
  })
})

test('invoke skips JSON.stringify when no post-execute listener exists and bounds huge outputs when listening', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  let toJsonCalls = 0
  const hugePayload = {
    code: 0,
    stdout: 'A'.repeat(4 * 1024 * 1024),
    stderr: '',
    marker: {
      toJSON() {
        toJsonCalls += 1
        return 'serialized'
      },
    },
  }
  ctx.tools.register({
    name: 'huge_out',
    description: 'huge output',
    parameters: { type: 'object', properties: {} },
    execute: () => {
      ctx.tools.report(hugePayload)
      return hugePayload
    },
  })

  // Without post-execute or progress listeners, neither invoke nor report should serialize the payload.
  const res = await ctx.tools.invoke('huge_out')
  assert.equal(res, hugePayload)
  assert.equal(toJsonCalls, 0)

  // With listeners active, outputs are bounded before full JSON.stringify.
  const postEvents: Array<{ name: string; ok: boolean; detail: string }> = []
  const progressEvents: string[] = []
  const off = ctx.on('tools/post-execute', (payload) => postEvents.push(payload))
  try {
    await runWithToolProgress((detail) => progressEvents.push(detail), () => ctx.tools.invoke('huge_out'))
    assert.equal(postEvents.length, 1)
    assert.equal(progressEvents.length, 1)
    assert.ok(postEvents[0]!.detail.length <= tools.MAX_TOOL_DETAIL_CHARS + 64)
    assert.ok(progressEvents[0]!.length <= tools.MAX_TOOL_DETAIL_CHARS + 64)
    assert.match(postEvents[0]!.detail, /chars clipped/)
  } finally {
    off()
  }
})
