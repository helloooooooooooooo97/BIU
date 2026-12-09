import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as systemPrompt from './system-prompt.ts'
import { formatReplyLanguageHint, normalizePromptLocale, runWithPromptLocale } from './system-prompt.ts'

test('system prompt sections assemble in id order', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  ctx.systemPrompt.register('z-tail', '尾部')
  ctx.systemPrompt.register('a-head', '头部')
  const text = ctx.systemPrompt.assemble()
  assert.match(text, /头部[\s\S]*尾部/)
  assert.match(text, /可用工具/)
})

test('assemble appends live ui context', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  const text = ctx.systemPrompt.assemble({
    sessionId: 's1',
    sessionTitle: '配图',
    route: '/database/pages/record/p002',
    focusTitle: '爱乐之城',
    focusPath: '/pages/p002',
  })
  assert.match(text, /当前界面/)
  assert.match(text, /主代理：配图 id=s1/)
  assert.match(text, /爱乐之城 \/pages\/p002/)
})

test('assemble injects reply language guidance from explicit option, live context, ALS scope, and defaultLocale', async () => {
  assert.equal(normalizePromptLocale('en-GB'), 'en-US')
  assert.equal(normalizePromptLocale('zh_Hans'), 'zh-CN')
  assert.equal(normalizePromptLocale('system'), null)
  assert.equal(formatReplyLanguageHint(null), '')

  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)

  const enPrompt = ctx.systemPrompt.assemble(undefined, { locale: 'en-US' })
  assert.match(enPrompt, /English \(en-US\)/)
  assert.match(enPrompt, /unless the user explicitly writes in or asks for another language/)

  const zhPrompt = ctx.systemPrompt.assemble(undefined, { locale: 'zh-CN' })
  assert.match(zhPrompt, /简体中文（zh-CN）/)

  const fromLive = ctx.systemPrompt.assemble({
    sessionId: 's2',
    locale: 'en',
  } as Parameters<typeof ctx.systemPrompt.assemble>[0])
  assert.match(fromLive, /English \(en-US\)/)

  const fromScope = runWithPromptLocale('en-US', () => ctx.systemPrompt.assemble())
  assert.match(fromScope, /English \(en-US\)/)

  // Explicit option overrides scoped locale
  const overrideScope = runWithPromptLocale('en-US', () =>
    ctx.systemPrompt.assemble(undefined, { locale: 'zh-CN' }),
  )
  assert.match(overrideScope, /简体中文（zh-CN）/)

  // Default locale fallback
  ctx.systemPrompt.setDefaultLocale('en-US')
  assert.equal(ctx.systemPrompt.getDefaultLocale(), 'en-US')
  assert.match(ctx.systemPrompt.assemble(), /English \(en-US\)/)
})
