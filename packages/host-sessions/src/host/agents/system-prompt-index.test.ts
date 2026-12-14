import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as systemPrompt from './system-prompt.ts'
import {
  currentPromptLocale,
  formatReplyLanguageHint,
  normalizePromptLocale,
  runWithPromptLocale,
} from './system-prompt.ts'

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

test('assemble executes section callbacks inside runWithPromptLocale, strengthens neutral-input hint, and localizes live UI context', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)

  let seenArg: string | null | undefined = 'unset'
  let seenAls: string | undefined
  ctx.systemPrompt.register('custom.section', (locale) => {
    seenArg = locale
    seenAls = currentPromptLocale()
    return locale === 'en-US' ? 'English section body' : '中文分段正文'
  })

  const enPrompt = ctx.systemPrompt.assemble(
    {
      sessionId: 's-en',
      sessionTitle: 'Debug Bot',
      route: '/database/pages/record/p1',
      focusTitle: 'Launch Plan',
      focusPath: '/pages/p1',
    },
    { locale: 'en-US' },
  )
  assert.equal(seenArg, 'en-US')
  assert.equal(seenAls, 'en-US')
  assert.match(enPrompt, /English section body/)
  assert.match(enPrompt, /You are an assistant in the BIU workspace/)
  assert.match(enPrompt, /Available tools change as plugins load or unload/)
  assert.match(enPrompt, /"\?\?\?"/)
  assert.match(enPrompt, /Current UI/)
  assert.match(enPrompt, /Primary agent: Debug Bot id=s-en/)
  assert.doesNotMatch(enPrompt, /[\u4e00-\u9fff]/)

  // Explicit zh-CN overrides outer en-US ALS for section callbacks too
  const zhOverride = runWithPromptLocale('en-US', () =>
    ctx.systemPrompt.assemble(undefined, { locale: 'zh-CN' }),
  )
  assert.equal(seenArg, 'zh-CN')
  assert.equal(seenAls, 'zh-CN')
  assert.match(zhOverride, /中文分段正文/)
  assert.match(zhOverride, /可用工具会随插件装卸变化/)
})

test('assembleAsync prefers async section resolvers, preserves locale across awaits, and never calls sync fallback', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)

  let syncCalled = 0
  let asyncCalled = 0
  let seenLocaleAfterAwait: string | undefined

  ctx.systemPrompt.register('z-async', {
    sync: () => {
      syncCalled += 1
      throw new Error('sync resolver must not be invoked by assembleAsync')
    },
    async: async (locale) => {
      asyncCalled += 1
      await Promise.resolve()
      seenLocaleAfterAwait = currentPromptLocale()
      return locale === 'en-US' ? 'Async English section' : '异步中文段落'
    },
  })
  ctx.systemPrompt.register('a-static', '头部')

  const enPrompt = await ctx.systemPrompt.assembleAsync(undefined, { locale: 'en-US' })
  assert.equal(syncCalled, 0)
  assert.equal(asyncCalled, 1)
  assert.equal(seenLocaleAfterAwait, 'en-US')
  assert.match(enPrompt, /头部[\s\S]*Async English section/)
  assert.match(enPrompt, /You are an assistant in the BIU workspace/)
  assert.match(enPrompt, /Available tools change as plugins load or unload/)

  const zhPrompt = await runWithPromptLocale('en-US', () =>
    ctx.systemPrompt.assembleAsync(undefined, { locale: 'zh-CN' }),
  )
  assert.equal(syncCalled, 0)
  assert.equal(asyncCalled, 2)
  assert.equal(seenLocaleAfterAwait, 'zh-CN')
  assert.match(zhPrompt, /异步中文段落/)
})
