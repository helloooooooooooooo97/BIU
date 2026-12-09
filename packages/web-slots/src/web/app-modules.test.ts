import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import {
  ensureLocaleLoaded,
  registerMessages,
  resetI18nForTesting,
  setLocalePreference,
} from '@biu/public-i18n'
import * as appModules from './app-modules.ts'
import {
  AppModulesService,
  moduleIdFromPath,
  resolveAppModuleDescription,
  resolveAppModuleLabel,
} from './app-modules.ts'

test('builtin list is only agent', async () => {
  const ctx = new Context()
  await ctx.plugin(appModules)
  const svc = ctx.appModules as AppModulesService
  assert.deepEqual(
    svc.list().map((item) => item.id),
    ['agent'],
  )
  assert.equal(moduleIdFromPath('/'), 'agent')
  assert.equal(moduleIdFromPath('/agents/abc'), 'agent')
})

test('plugins register routes; shell does not hardcode them', async () => {
  const ctx = new Context()
  await ctx.plugin(appModules)
  const svc = ctx.appModules as AppModulesService
  svc.register({ id: 'tasks', label: 'Tasks', path: '/tasks', order: 20 })
  svc.register({ id: 'extra', label: 'Extra', path: '/extra', order: 80 })
  const plugins = svc.plugins()
  assert.equal(moduleIdFromPath('/tasks', plugins), 'tasks')
  assert.equal(moduleIdFromPath('/extra', plugins), 'extra')
  assert.equal(svc.list().map((item) => item.id).join(','), 'agent,tasks,extra')
  assert.equal(svc.isNavReady(), false)
  svc.markNavReady()
  assert.equal(svc.isNavReady(), true)
})

test('plugins() and list() return stable array references until version bumps', async () => {
  const ctx = new Context()
  await ctx.plugin(appModules)
  const svc = ctx.appModules as AppModulesService
  const list0 = svc.list()
  const plugins0 = svc.plugins()
  assert.equal(svc.list(), list0)
  assert.equal(svc.plugins(), plugins0)

  svc.register({ id: 'tasks', label: 'Tasks', path: '/tasks', order: 20 })
  const list1 = svc.list()
  const plugins1 = svc.plugins()
  assert.notEqual(list1, list0)
  assert.notEqual(plugins1, plugins0)
  assert.equal(svc.list(), list1)
  assert.equal(svc.plugins(), plugins1)
})

test('resolveAppModuleLabel and resolveAppModuleDescription translate dynamically via labelKey/descriptionKey', async () => {
  registerMessages('testmod', 'zh-CN', { label: '任务中心', desc: '管理所有任务' })
  registerMessages('testmod', 'en-US', { label: 'Task Center', desc: 'Manage all tasks' })

  const ctx = new Context()
  await ctx.plugin(appModules)
  const svc = ctx.appModules as AppModulesService
  svc.register({
    id: 'tasks',
    label: '任务中心',
    labelKey: 'testmod:label',
    description: '管理所有任务',
    descriptionKey: 'testmod:desc',
    path: '/tasks',
  })

  try {
    setLocalePreference('zh-CN')
    await ensureLocaleLoaded('zh-CN')
    const mod = svc.plugins()[0]!
    assert.equal(resolveAppModuleLabel(mod), '任务中心')
    assert.equal(resolveAppModuleDescription(mod), '管理所有任务')

    setLocalePreference('en-US')
    await ensureLocaleLoaded('en-US')
    assert.equal(resolveAppModuleLabel(mod), 'Task Center')
    assert.equal(resolveAppModuleDescription(mod), 'Manage all tasks')

    // Backwards-compatible modules without keys fall back to label/description
    assert.equal(resolveAppModuleLabel({ label: 'Plain' }), 'Plain')
    assert.equal(resolveAppModuleDescription({ description: 'Plain desc' }), 'Plain desc')
  } finally {
    resetI18nForTesting()
  }
})
