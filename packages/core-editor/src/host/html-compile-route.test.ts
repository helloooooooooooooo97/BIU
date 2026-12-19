import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as coreEditorHost from './index.ts'

test('core-editor host registers builtin html_block_compile tool and compile route', async () => {
  const tools = new Map<string, { description: string; execute: (args: Record<string, unknown>) => unknown }>()
  const annotations: Array<{ name: string; text: string }> = []
  const routes = new Map<string, (route: unknown) => Promise<void> | void>()

  const ctx = new Context()
  ctx.provide('tools')
  ctx.set('tools', {
    annotate(name: string, text: string) {
      annotations.push({ name, text })
    },
    register(spec: { name: string; description: string; execute: (args: Record<string, unknown>) => unknown }) {
      tools.set(spec.name, spec)
    },
  } as never)
  ctx.provide('http')
  ctx.set('http', {
    route(method: string, path: string, handler: (route: unknown) => Promise<void> | void) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)

  const fork = ctx.plugin(coreEditorHost)
  await new Promise((resolve) => setTimeout(resolve, 10))

  try {
    const htmlTool = tools.get('html_block_compile')
    assert.ok(htmlTool, 'html_block_compile tool registered')
    assert.deepEqual(htmlTool?.execute({ source: '<div>ok</div>' }), {
      ok: true,
      mode: 'markup',
    })
    const bad = htmlTool?.execute({ source: '<script src="https://x.test/a.js"></script>' }) as {
      ok: boolean
      error?: string
      mode?: string
      report?: string
    }
    assert.equal(bad.ok, false)
    assert.equal(bad.report, undefined)
    assert.match(bad.error ?? '', /external script src/)

    const sandboxTool = tools.get('sandbox_compile')
    assert.ok(sandboxTool, 'sandbox_compile tool registered')
    assert.deepEqual(sandboxTool?.execute({ source: 'function App() { return <div>ok</div> }' }), {
      ok: true,
      mode: 'jsx',
    })
    const badSandbox = sandboxTool?.execute({ source: 'import React from "react"; function App() { return null }' }) as {
      ok: boolean
      error?: string
      report?: string
    }
    assert.equal(badSandbox.ok, false)
    assert.equal(badSandbox.report, undefined)
    assert.ok(badSandbox.error)

    assert.ok(annotations.some((item) => item.name === 'db_content' && item.text.includes('HTML 是内置块')))
    assert.ok(annotations.some((item) => item.name === 'db_file' && item.text.includes('.html')))

    const compileRoute = routes.get('POST /api/page-html-blocks/compile')
    assert.ok(compileRoute, 'POST /api/page-html-blocks/compile route registered')
    let sent: { status: number; body: unknown } | null = null
    await compileRoute!({
      json: async () => ({ html: '<div>hi</div><script>const x = 1;</script>' }),
      send: (status: number, body: unknown) => {
        sent = { status, body }
      },
    })
    assert.deepEqual(sent, {
      status: 200,
      body: { ok: true, mode: 'script', report: 'ok mode=script' },
    })
  } finally {
    fork.dispose()
  }
})
