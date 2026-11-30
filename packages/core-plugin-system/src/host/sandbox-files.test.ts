/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
import { CLOUD_HOST_PLUGIN_ERROR, PluginStoreService } from './store.ts'
import { pluginsCollection } from './collection.ts'

function stubHub(ctx: Context) {
  class StubHub extends Service {
    constructor(c: Context) {
      super(c, 'hub')
    }
    register() {}
    drop() {
      return Promise.resolve()
    }
  }
  new StubHub(ctx)
}

function stubCloudAccount(ctx: Context, opts: { accountId: string; workspaceId: string; superAdmin?: boolean }) {
  class StubAccount extends Service {
    store = {
      isMember: (acc: string, ws: string) => acc === opts.accountId && ws === opts.workspaceId,
      isSuperAdmin: (acc: string) => Boolean(opts.superAdmin && acc === opts.accountId),
      pluginOwnerWorkspace: () => null,
      recordPluginPackage: () => {},
    }
    constructor(c: Context) {
      super(c, 'account')
    }
  }
  new StubAccount(ctx)
}

test('sandbox files API supports multi-file authoring, list/read/write/delete, and pack bundling without bash/fs_write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-sandbox-files-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    // 1. 通过 initSandbox({ files }) 一次性写入多文件前端插件
    await store.initSandbox({
      id: 'page-poll',
      name: '投票块',
      blurb: '页面内嵌单选/多选投票块',
      headless: true,
      files: {
        'web/helper.ts': `export const POLL_LABEL = '投票统计'\n`,
        'web/index.tsx': `import { POLL_LABEL } from './helper.ts'\nexport const name = 'page-poll'\nexport function apply() { return POLL_LABEL }\n`,
      },
    })

    // 2. 列出沙箱内文件
    const listed = await store.listSandboxFiles('page-poll')
    const paths = listed.files.map((f) => f.path)
    assert.equal(paths.includes('manifest.json'), true)
    assert.equal(paths.includes('package.json'), true)
    assert.equal(paths.includes('web/index.tsx'), true)
    assert.equal(paths.includes('web/helper.ts'), true)

    // 3. 读取单个文件
    const readHelper = await store.readSandboxFile('page-poll', 'web/helper.ts')
    assert.match(readHelper.content, /投票统计/)

    // 4. 修改文件并新增临时文件，随后删除临时文件
    await store.writeSandboxFile('page-poll', 'web/helper.ts', {
      content: `export const POLL_LABEL = 'LIVE_POLL_STATS'\n`,
    })
    await store.writeSandboxFile('page-poll', 'web/temp.ts', { content: 'export const x = 1\n' })
    assert.equal((await store.listSandboxFiles('page-poll')).files.some((f) => f.path === 'web/temp.ts'), true)

    const del = await store.writeSandboxFile('page-poll', 'web/temp.ts', { delete: true })
    assert.equal(del.deleted, true)
    assert.equal((await store.listSandboxFiles('page-poll')).files.some((f) => f.path === 'web/temp.ts'), false)

    // 5. pack 正常打包相对 import 的子模块
    await store.pack('page-poll')
    const bundle = await readFile(join(dir, '.plugin', 'page-poll', 'web.js'), 'utf8')
    assert.match(bundle, /LIVE_POLL_STATS/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sandbox file APIs enforce path containment, JSON validation, and cloud host-code restriction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-sandbox-sec-'))
  const prevOnline = process.env.BIU_ONLINE
  try {
    const ctx = new Context()
    stubHub(ctx)
    stubCloudAccount(ctx, { accountId: 'acc-1', workspaceId: 'ws-1' })
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    process.env.BIU_ONLINE = '1'
    await runWithAccount('acc-1', () =>
      runWithRequestWorkspace('ws-1', async () => {
        // 云端禁止通过 files 写入 host/
        await assert.rejects(
          () =>
            store.initSandbox({
              id: 'cloud-bad',
              name: 'CloudBad',
              headless: true,
              files: { 'host/index.ts': 'export function apply() {}' },
            }),
          new RegExp(CLOUD_HOST_PLUGIN_ERROR.slice(0, 12)),
        )

        // 云端允许写纯前端多文件插件
        await store.initSandbox({
          id: 'cloud-poll',
          name: '云端投票',
          headless: true,
          webJs: `export const name = 'cloud-poll'\nexport function apply() {}\n`,
        })

        // 云端禁止通过 writeSandboxFile 写入 host/
        await assert.rejects(
          () => store.writeSandboxFile('cloud-poll', 'host/index.ts', { content: 'export function apply() {}' }),
          new RegExp(CLOUD_HOST_PLUGIN_ERROR.slice(0, 12)),
        )

        // 路径逃逸与禁止目录全部拒绝
        for (const bad of ['../secret.txt', '/etc/passwd', 'web/../../outside.ts', 'node_modules/pkg/index.js', '.git/config']) {
          await assert.rejects(() => store.readSandboxFile('cloud-poll', bad), /invalid sandbox file path/)
          await assert.rejects(() => store.writeSandboxFile('cloud-poll', bad, { content: 'x' }), /invalid sandbox file path/)
        }

        // 禁止删除 manifest.json，且写入 manifest.json/package.json 必须是合法 JSON 对象
        await assert.rejects(() => store.writeSandboxFile('cloud-poll', 'manifest.json', { delete: true }), /不能删除 manifest\.json/)
        await assert.rejects(() => store.writeSandboxFile('cloud-poll', 'package.json', { content: '{bad json' }), /必须是合法 JSON/)
        await assert.rejects(() => store.writeSandboxFile('cloud-poll', 'package.json', { content: '[]' }), /必须是 JSON 对象/)

        // 通过 pluginsCollection 的 db_action 路由完整跑通 sandbox_files / read_file / write_file
        const spec = pluginsCollection(store)
        const writeAct = spec.actions!.find((a) => a.id === 'write_file')!
        const readAct = spec.actions!.find((a) => a.id === 'read_file')!
        const listAct = spec.actions!.find((a) => a.id === 'sandbox_files')!

        assert.equal(writeAct.for, 'agent')
        assert.equal(readAct.for, 'agent')
        assert.equal(listAct.for, 'agent')
        assert.equal(writeAct.requiredAction, 'resource:update')
        assert.equal(readAct.requiredAction, 'resource:read')
        assert.equal(listAct.requiredAction, 'resource:read')

        await writeAct.run!('cloud-poll', { id: 'cloud-poll' }, { file: 'web/Card.tsx', content: 'export const Card = () => null\n' })
        const readBack = (await readAct.run!('cloud-poll', { id: 'cloud-poll' }, { file: 'web/Card.tsx' })) as { content: string }
        assert.match(readBack.content, /export const Card/)
        const listed = (await listAct.run!('cloud-poll', { id: 'cloud-poll' }, {})) as { files: Array<{ path: string }> }
        assert.equal(listed.files.some((f) => f.path === 'web/Card.tsx'), true)
      }),
    )
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await rm(dir, { recursive: true, force: true })
  }
})

test('cloud builtin creation is restricted to super admin and manifest.json privilege escalation is blocked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-builtin-guard-'))
  const prevOnline = process.env.BIU_ONLINE
  try {
    const ctx = new Context()
    stubHub(ctx)
    class DualAccount extends Service {
      store = {
        isMember: (acc: string, ws: string) => (acc === 'member-1' || acc === 'admin-1') && ws === 'ws-1',
        isSuperAdmin: (acc: string) => acc === 'admin-1',
        pluginOwnerWorkspace: () => null,
        recordPluginPackage: () => {},
      }
      constructor(c: Context) {
        super(c, 'account')
      }
    }
    new DualAccount(ctx)

    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()
    const spec = pluginsCollection(store)
    const sandboxAct = spec.actions!.find((a) => a.id === 'sandbox')!
    const writeAct = spec.actions!.find((a) => a.id === 'write_file')!

    assert.equal(Boolean((sandboxAct.parameters?.properties as Record<string, unknown>)?.builtin), true)

    process.env.BIU_ONLINE = '1'

    // 1. 普通成员：通过 sandbox args.builtin、files 覆盖 manifest.json、write_file 篡改 manifest.json 均被拦截
    await runWithAccount('member-1', () =>
      runWithRequestWorkspace('ws-1', async () => {
        await assert.rejects(
          async () => {
            await sandboxAct.run!(
              'member-builtin',
              { id: 'member-builtin' },
              { name: '伪装内置', builtin: true, headless: true, webJs: 'export const name = "member-builtin"\nexport function apply() {}\n' },
            )
          },
          /只有超级管理员可以更改内置插件/,
        )
        assert.equal(store.isBuiltin('member-builtin'), false)

        await assert.rejects(
          async () => {
            await sandboxAct.run!(
              'member-files-bypass',
              { id: 'member-files-bypass' },
              {
                name: '绕过测试',
                headless: true,
                files: {
                  'manifest.json': JSON.stringify({ id: 'member-files-bypass', name: '绕过测试', headless: true, builtin: true }),
                },
              },
            )
          },
          /禁止在 files 中直接覆盖 manifest\.json/,
        )
        await assert.rejects(
          async () => {
            await sandboxAct.run!(
              'member-files-bypass-case',
              { id: 'member-files-bypass-case' },
              {
                name: '大小写绕过',
                headless: true,
                files: {
                  'MANIFEST.JSON': JSON.stringify({ id: 'member-files-bypass-case', name: '大小写绕过', headless: true, builtin: true }),
                },
              },
            )
          },
          /禁止在 files 中直接覆盖 manifest\.json/,
        )
        assert.equal(store.isBuiltin('member-files-bypass'), false)

        // 先建一个普通沙箱，再尝试通过 write_file 提权或篡改 id / 大小写 Host 目录
        await sandboxAct.run!(
          'member-normal',
          { id: 'member-normal' },
          { name: '普通插件', headless: true, webJs: 'export const name = "member-normal"\nexport function apply() {}\n' },
        )
        await assert.rejects(
          async () => {
            await writeAct.run!(
              'member-normal',
              { id: 'member-normal' },
              {
                file: 'manifest.json',
                content: JSON.stringify({ id: 'member-normal', name: '普通插件', headless: true, builtin: true }),
              },
            )
          },
          /只有超级管理员可以更改内置插件/,
        )
        await assert.rejects(
          async () => {
            await writeAct.run!(
              'member-normal',
              { id: 'member-normal' },
              {
                file: 'Manifest.json',
                content: JSON.stringify({ id: 'member-normal', name: '普通插件', headless: true, builtin: true }),
              },
            )
          },
          /只有超级管理员可以更改内置插件/,
        )
        await assert.rejects(
          async () => {
            await writeAct.run!(
              'member-normal',
              { id: 'member-normal' },
              {
                file: 'manifest.json',
                content: JSON.stringify({ id: 'other-plugin', name: '篡改ID', headless: true }),
              },
            )
          },
          /manifest\.json 中的 id 必须与插件 ID 一致/,
        )
        await assert.rejects(
          async () => {
            await writeAct.run!(
              'member-normal',
              { id: 'member-normal' },
              {
                file: 'manifest.json',
                content: JSON.stringify({ id: 'member-normal', name: '普通插件', headless: true, builtin: 'yes' }),
              },
            )
          },
          /builtin 必须是布尔值/,
        )
        await assert.rejects(
          async () => {
            await writeAct.run!(
              'member-normal',
              { id: 'member-normal' },
              { file: 'Host/index.ts', content: 'export function apply() {}' },
            )
          },
          new RegExp(CLOUD_HOST_PLUGIN_ERROR.slice(0, 12)),
        )
        assert.equal(store.isBuiltin('member-normal'), false)

        // 普通成员合法修改非内置 manifest.json（保持相同 id 且不含 builtin: true）依然放行
        await writeAct.run!(
          'member-normal',
          { id: 'member-normal' },
          {
            file: 'manifest.json',
            content: JSON.stringify({ id: 'member-normal', name: '普通插件改名', blurb: '说明', headless: true }),
          },
        )
        assert.equal(store.isBuiltin('member-normal'), false)
      }),
    )

    // 2. 超级管理员：可通过 sandbox args.builtin: true 直接创建云端内置插件（含 host 代码），也可通过 write_file 标记内置
    await runWithAccount('admin-1', () =>
      runWithRequestWorkspace('ws-1', async () => {
        await sandboxAct.run!(
          'official-cloud-tool',
          { id: 'official-cloud-tool' },
          {
            name: '官方云端工具',
            builtin: true,
            headless: true,
            hostJs: 'export const name = "official-cloud-tool"\nexport function apply() {}\n',
          },
        )
        assert.equal(store.isBuiltin('official-cloud-tool'), true)
        const manifestRaw = JSON.parse(
          await readFile(join(dir, '.plugin-dev', 'official-cloud-tool', 'manifest.json'), 'utf8'),
        ) as { builtin?: boolean; id?: string }
        assert.equal(manifestRaw.id, 'official-cloud-tool')
        assert.equal(manifestRaw.builtin, true)

        await writeAct.run!(
          'member-normal',
          { id: 'member-normal' },
          {
            file: 'manifest.json',
            content: JSON.stringify({ id: 'member-normal', name: '升级为内置', headless: true, builtin: true }),
          },
        )
        assert.equal(store.isBuiltin('member-normal'), true)
      }),
    )
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await rm(dir, { recursive: true, force: true })
  }
})
