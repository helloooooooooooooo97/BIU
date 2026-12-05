import { withBuiltinFields } from '@biu/type-file-system'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import type { DbRecord } from '@biu/type-file-system'
import { BIU_GITHUB, BIU_OFFICIAL_NAME, pluginsCollection } from './collection.ts'
import type { PluginStoreService } from './store.ts'

function stubStore(partial: Partial<PluginStoreService>): PluginStoreService {
  return {
    list: () => Promise.resolve([]),
    listSandboxes: () => Promise.resolve([]),
    readReadme: async () => '',
    writeReadme: async () => {},
    openPlugin: async () => undefined,
    close: async () => {},
    pack: async (id: string) => ({ id, sandboxPath: '', pluginPath: '', codeVersion: 'abc123', versionLabel: 'v1', versionCreated: true }),
    uninstall: async () => {},
    pluginPath: (id: string) => `/workspace/.plugin/${id}`,
    sandboxPath: (id: string) => `/workspace/.plugin-dev/${id}`,
    ...partial,
  } as PluginStoreService
}

test('pluginsCollection lists installed plugins and sandboxes in one table', async () => {
  const items: DbRecord[] = [{ id: 'demo', name: 'Demo', enabled: false }]
  const calls: string[] = []
  const spec = pluginsCollection(stubStore({
    list: () =>
      Promise.resolve([
        {
          id: 'demo',
          name: 'Demo',
          blurb: 'hi',
          tags: ['lab'],
          author: 'ann',
          authorUrl: '',
          enabled: false,
          running: false,
          bytes: 12,
          createdAt: 1,
          updatedAt: 2,
          lastRunAt: null,
          hasHost: true,
          hasWeb: true,
          codeVersion: 'abc123def456',
        },
      ]),
    listSandboxes: () =>
      Promise.resolve([
        {
          id: 'draft-hello',
          name: 'Hello',
          blurb: '',
          tags: [],
          author: '',
          authorUrl: '',
          hasHost: true,
          hasWeb: false,
          createdAt: 1,
          updatedAt: 2,
        },
      ]),
    async openPlugin(id: string) {
      calls.push(`open:${id}`)
      items[0]!.enabled = true
      return undefined
    },
    async close(id: string) {
      calls.push(`close:${id}`)
      items[0]!.enabled = false
    },
    async pack(id: string) {
      calls.push(`pack:${id}`)
      return { id, sandboxPath: '', pluginPath: '', codeVersion: 'abc123', versionLabel: 'v1', versionCreated: true }
    },
    async uninstall(id: string) {
      calls.push(`uninstall:${id}`)
    },
  }))
  assert.equal(spec.path, '/plugins')
  assert.equal(spec.view?.moduleId, 'plugins')
  const listed = await spec.list()
  const demo = listed.find((row) => row.id === 'demo')
  const draft = listed.find((row) => row.id === 'draft-hello')
  assert.equal(demo?.installed, true)
  assert.equal(demo?.pluginPath, '/workspace/.plugin/demo')
  assert.equal(demo?.sandbox, undefined)
  assert.equal(demo?.shellWidth, undefined)
  assert.equal(demo?.hasWeb, true)
  assert.equal(demo?.codeVersion, 'abc123def456')
  assert.equal(demo?.headless, undefined)
  assert.equal(draft?.sandbox, true)
  assert.equal(draft?.sandboxPath, '/workspace/.plugin-dev/draft-hello')
  assert.equal(draft?.installed, undefined)
  assert.equal(draft?.running, undefined)
  assert.equal(draft?.bytes, undefined)
  assert.equal(draft?.codeVersion, undefined)
  assert.equal(draft?.shellWidth, undefined)
  assert.deepEqual(
    spec.actions?.map((item) => item.id),
    [
      'sandbox',
      'sandbox_files',
      'read_file',
      'write_file',
      'start',
      'stop',
      'pack',
      'repack',
      'uninstall',
      'versions',
      'install_version',
      'uninstall_mine',
      'rollback_source',
      'takedown',
      'lift_takedown',
      'import_github',
      'submit_public',
    ],
  )
  await spec.actions!.find((item) => item.id === 'start')!.run!('demo', demo!)
  await spec.actions!.find((item) => item.id === 'pack')!.run!('draft-hello', draft!)
  assert.deepEqual(calls, ['open:demo', 'pack:draft-hello'])
  assert.equal(typeof spec.update, 'function')
  assert.equal(spec.schema.contentField, 'readme')
  assert.match(String(spec.view?.blurb ?? ''), /示例写法/)
  assert.match(String(spec.view?.blurb ?? ''), /:::editorBlock/)
  const pluginFields = withBuiltinFields(spec.schema.fields, spec.schema.contentField, 'title', spec.schema.builtins)
  assert.equal(spec.schema.labelField ?? 'title', 'title')
  assert.ok(pluginFields.title)
  assert.equal(pluginFields.builtin?.type, 'boolean')
  assert.equal(pluginFields.name, undefined)
  assert.equal(spec.schema.columns?.[0], 'title')
  assert.deepEqual(spec.records, { update: false, create: false, delete: true })
  assert.equal(typeof spec.remove, 'function')
  assert.ok(spec.schema.columns?.includes('sandbox'))
  assert.ok(spec.schema.columns?.includes('sandboxPath'))
  assert.ok(spec.schema.columns?.includes('pluginPath'))
  assert.ok(spec.schema.columns?.includes('installed'))
  assert.equal(spec.schema.columns?.includes('tags'), false)
  assert.ok(spec.schema.columns?.includes('codeVersion'))
  assert.equal(pluginFields.codeVersion?.label, '代码版本')
  assert.equal(pluginFields.tags, undefined)
  assert.equal(pluginFields.emoji?.writable, true)
  assert.deepEqual(spec.actions?.find((item) => item.id === 'start')?.when, { installed: true, running: false })
  assert.deepEqual(spec.actions?.find((item) => item.id === 'pack')?.when, {
    sandbox: true,
    installed: false,
    canManagePackage: true,
  })
  assert.equal(spec.actions?.find((item) => item.id === 'start')?.requiredAction, 'resource:read')
  assert.equal(spec.actions?.find((item) => item.id === 'stop')?.requiredAction, 'resource:read')
  assert.equal(spec.actions?.find((item) => item.id === 'pack')?.requiredAction, 'resource:update')
  assert.deepEqual(spec.actions?.find((item) => item.id === 'repack')?.when, {
    sandbox: true,
    installed: true,
    canManagePackage: true,
  })
  assert.equal(spec.actions?.find((item) => item.id === 'repack')?.for, 'agent')
  assert.equal(spec.actions?.find((item) => item.id === 'repack')?.requiredAction, 'resource:update')
  assert.equal(spec.actions?.find((item) => item.id === 'sandbox')?.requiredAction, 'resource:read')
  assert.deepEqual(spec.actions?.find((item) => item.id === 'uninstall')?.when, { installed: true, canManagePackage: true })
  assert.equal(spec.actions?.find((item) => item.id === 'uninstall')?.requiredAction, 'resource:delete')
  assert.equal(spec.actions?.find((item) => item.id === 'sandbox')?.for, 'agent')
  assert.equal(spec.actions?.find((item) => item.id === 'sandbox_files')?.for, 'agent')
  assert.equal(spec.actions?.find((item) => item.id === 'read_file')?.for, 'agent')
  assert.equal(spec.actions?.find((item) => item.id === 'write_file')?.for, 'agent')
  assert.equal(spec.actions?.find((item) => item.id === 'sandbox_files')?.requiredAction, 'resource:read')
  assert.equal(spec.actions?.find((item) => item.id === 'read_file')?.requiredAction, 'resource:read')
  assert.equal(spec.actions?.find((item) => item.id === 'write_file')?.requiredAction, 'resource:update')
  assert.deepEqual(
    (spec.actions?.find((item) => item.id === 'sandbox')?.parameters as { properties?: { scope?: { enum?: string[] } } } | undefined)
      ?.properties?.scope?.enum,
    ['personal', 'workspace', 'shared', 'local'],
  )
  assert.match(String(spec.view?.blurb ?? ''), /args\.scope/)
  assert.equal(spec.actions?.find((item) => item.id === 'start')?.for, undefined)
})

test('headless plugins omit shell columns', async () => {
  const spec = pluginsCollection(stubStore({
    list: () =>
      Promise.resolve([
        {
          id: 'skin',
          name: 'Skin',
          blurb: '',
          tags: [],
          author: '',
          authorUrl: '',
          enabled: true,
          running: true,
          bytes: 8,
          createdAt: 1,
          updatedAt: 2,
          lastRunAt: null,
          hasHost: false,
          hasWeb: true,
          headless: true,
        },
      ]),
    listSandboxes: () => Promise.resolve([]),
    openPlugin: async () => undefined,
    close: async () => {},
    pack: async (id: string) => ({ id, sandboxPath: '', pluginPath: '', codeVersion: 'abc123', versionLabel: 'v1', versionCreated: true }),
    uninstall: async () => {},
  }))
  const listed = await spec.list()
  assert.equal(listed[0]?.headless, true)
  assert.equal(listed[0]?.shellWidth, undefined)
  assert.ok(spec.schema.columns?.includes('headless'))
})

test('same id with sandbox and install merges into one row', async () => {
  const spec = pluginsCollection(stubStore({
    list: () =>
      Promise.resolve([
        {
          id: 'echo',
          name: 'Echo',
          blurb: 'packed',
          tags: [],
          author: '',
          authorUrl: '',
          enabled: true,
          running: true,
          bytes: 40,
          createdAt: 1,
          updatedAt: 4,
          lastRunAt: 3,
          hasHost: true,
          hasWeb: false,
        },
      ]),
    listSandboxes: () =>
      Promise.resolve([
        {
          id: 'echo',
          name: 'Echo draft',
          blurb: 'src',
          tags: [],
          author: '',
          authorUrl: '',
          hasHost: true,
          hasWeb: false,
          createdAt: 1,
          updatedAt: 9,
        },
      ]),
    openPlugin: async () => undefined,
    close: async () => {},
    pack: async (id: string) => ({ id, sandboxPath: '', pluginPath: '', codeVersion: 'abc123', versionLabel: 'v1', versionCreated: true }),
    uninstall: async () => {},
  }))
  const listed = await spec.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0]?.id, 'echo')
  assert.equal(listed[0]?.installed, true)
  assert.equal(listed[0]?.sandbox, true)
  assert.equal(listed[0]?.running, true)
  assert.equal(listed[0]?.updatedAt, 9)
})

test('plugin intro is README.md via contentField readme', async () => {
  const files = new Map<string, string>()
  const spec = pluginsCollection(
    stubStore({
      list: () =>
        Promise.resolve([
          {
            id: 'demo',
            name: 'Demo',
            blurb: 'hi',
            tags: [],
            author: '',
            authorUrl: '',
            enabled: false,
            running: false,
            bytes: 12,
            createdAt: 1,
            updatedAt: 2,
            lastRunAt: null,
            hasHost: true,
            hasWeb: false,
          },
        ]),
      readReadme: async (id) => files.get(id) ?? '',
      writeReadme: async (id, markdown) => {
        files.set(id, markdown)
      },
    }),
  )
  const row = await spec.get!('demo')
  assert.equal(row?.readme, '')
  const written = await spec.update!('demo', { readme: '# Demo\n\n介绍\n' })
  assert.equal(written.readme, '# Demo\n\n介绍\n')
  assert.equal(files.get('demo'), '# Demo\n\n介绍\n')
  await assert.rejects(async () => spec.update!('demo', { name: '改名' }), /not writable/)
})

test('builtin listing prefers live sandbox name over a stale packed HTML title', async () => {
  const spec = pluginsCollection(stubStore({
    list: () => Promise.resolve([
      {
        id: 'page-sandbox',
        name: 'HTML',
        blurb: 'old',
        tags: ['html'],
        author: 'Biu',
        authorUrl: '',
        enabled: true,
        running: true,
        bytes: 12,
        createdAt: 1,
        updatedAt: 2,
        lastRunAt: null,
        hasHost: true,
        hasWeb: true,
        builtin: true,
      },
    ]),
    listSandboxes: () => Promise.resolve([
      {
        id: 'page-sandbox',
        name: 'Sandbox',
        blurb: '斜杠插入 Sandbox',
        tags: ['sandbox'],
        author: 'Biu',
        authorUrl: '',
        builtin: true,
        hasHost: true,
        hasWeb: true,
        createdAt: 1,
        updatedAt: 3,
      },
    ]),
  }))
  const row = (await spec.list()).find((item) => item.id === 'page-sandbox')
  assert.equal(row?.title, 'Sandbox')
  assert.equal(row?.name, 'Sandbox')
  assert.equal(row?.blurb, '斜杠插入 Sandbox')
  assert.equal(row?.builtin, true)
  assert.equal(row?.installed, true)
  assert.equal(row?.running, true)
})

test('builtin plugins list BIU官方 and the GitHub link', async () => {
  const spec = pluginsCollection(stubStore({
    list: () => Promise.resolve([]),
    listSandboxes: () => Promise.resolve([
      {
        id: 'api-playground',
        name: 'API 调试块',
        blurb: '调试',
        tags: [],
        author: 'Biu',
        authorUrl: '',
        builtin: true,
        hasHost: true,
        hasWeb: true,
        createdAt: 1,
        updatedAt: 2,
      },
    ]),
  }))
  const row = (await spec.list()).find((item) => item.id === 'api-playground')
  assert.equal(row?.author, BIU_OFFICIAL_NAME)
  assert.equal(row?.authorUrl, BIU_GITHUB)
  assert.deepEqual(row?.createdBy, { kind: 'user', name: BIU_OFFICIAL_NAME, url: BIU_GITHUB })
  assert.deepEqual(row?.updatedBy, [{ kind: 'user', name: BIU_OFFICIAL_NAME, url: BIU_GITHUB }])
  assert.equal(spec.schema.columns?.includes('createdBy'), true)
  assert.equal(spec.schema.columns?.includes('updatedBy'), true)
  assert.equal(withBuiltinFields(spec.schema.fields).author, undefined)
  assert.equal(withBuiltinFields(spec.schema.fields).authorUrl, undefined)
  assert.equal(spec.schema.columns?.includes('author'), false)
})

test('detached plugins expose uninstall_mine action and remove calls uninstallMyInstall instead of destroy', async () => {
  const calls: string[] = []
  const spec = pluginsCollection(stubStore({
    list: () => Promise.resolve([
      {
        id: 'ghost-factory',
        name: '代码工厂',
        blurb: '已移除源的独立快照',
        tags: [],
        author: '',
        authorUrl: '',
        enabled: false,
        running: false,
        bytes: 128,
        createdAt: 1,
        updatedAt: 2,
        lastRunAt: null,
        hasHost: false,
        hasWeb: true,
        codeVersion: 'abc123def456',
        detached: true,
      },
      {
        id: 'normal-plug',
        name: '普通插件',
        blurb: '正常插件',
        tags: [],
        author: 'me',
        authorUrl: '',
        enabled: false,
        running: false,
        bytes: 128,
        createdAt: 1,
        updatedAt: 2,
        lastRunAt: null,
        hasHost: false,
        hasWeb: true,
        codeVersion: 'def456abc123',
      },
    ]),
    listSandboxes: () => Promise.resolve([]),
    uninstallMyInstall: async (id: string) => {
      calls.push(`uninstallMyInstall:${id}`)
      return { id, removed: true }
    },
    destroy: async (id: string) => {
      calls.push(`destroy:${id}`)
    },
  }))
  const rows = await spec.list()
  const ghost = rows.find((item) => item.id === 'ghost-factory')
  assert.equal(ghost?.detached, true)
  assert.equal(ghost?.canManagePackage, undefined)
  const uninstallMine = spec.actions?.find((item) => item.id === 'uninstall_mine')
  assert.deepEqual(uninstallMine?.when, { installed: true, detached: true })
  assert.equal(uninstallMine?.tone, 'danger')
  assert.equal(uninstallMine?.for, undefined)
  assert.equal(uninstallMine?.placement, undefined)
  await spec.remove?.({ ids: ['ghost-factory', 'normal-plug'] })
  assert.deepEqual(calls, ['uninstallMyInstall:ghost-factory', 'destroy:normal-plug'])
})
