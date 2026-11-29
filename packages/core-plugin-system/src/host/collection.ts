import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { recordBuiltinValues } from '@biu/type-file-system'
import {
  createArgs,
  PLUGIN_PACK_DESCRIPTION,
  PLUGIN_READ_FILE_DESCRIPTION,
  PLUGIN_REPACK_DESCRIPTION,
  PLUGIN_SANDBOX_DESCRIPTION,
  PLUGIN_SANDBOX_FILES_DESCRIPTION,
  PLUGIN_SANDBOX_PROPERTIES,
  PLUGIN_WRITE_FILE_DESCRIPTION,
} from './plugin-create.ts'
import type { PluginStoreService, StoreListing } from './store.ts'

type SandboxListing = Awaited<ReturnType<PluginStoreService['listSandboxes']>>[number]

export const BIU_OFFICIAL_NAME = 'BIU官方'
export const BIU_GITHUB = 'https://github.com/helloooooooooooooo97/biu'

const BIU_OFFICIAL = { kind: 'user' as const, name: BIU_OFFICIAL_NAME, url: BIU_GITHUB }

function withOfficial<T extends { builtin?: boolean; author: string; authorUrl: string }>(row: T) {
  if (!row.builtin) return row
  return {
    ...row,
    author: BIU_OFFICIAL_NAME,
    authorUrl: BIU_GITHUB,
    createdBy: BIU_OFFICIAL,
    updatedBy: [BIU_OFFICIAL],
  }
}

function omitEmpty(row: DbRecord): DbRecord {
  const next: DbRecord = { id: row.id }
  for (const [key, value] of Object.entries(row)) {
    if (key === 'id') continue
    if (value == null || value === '' || value === false) continue
    if (Array.isArray(value) && value.length === 0) continue
    next[key] = value
  }
  return { ...next, ...recordBuiltinValues(row) }
}

function asInstalledRecord(row: StoreListing, store: PluginStoreService): DbRecord {
  const shell = row.shell
  return omitEmpty({
    ...withOfficial(row),
    title: row.name,
    installed: true,
    pluginPath: store.pluginPath(row.id),
    enabled: row.enabled,
    activationScope: row.activationScope ?? (row.enabled ? '仅自己' : '停用'),
    running: row.running,
    bytes: row.bytes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastRunAt: row.lastRunAt,
    hasHost: row.hasHost,
    hasWeb: row.hasWeb,
    codeVersion: row.codeVersion,
    headless: row.headless === true,
    ...(row.headless || !shell
      ? {}
      : {
          shellWidth: shell.width,
          shellHeight: shell.height,
          shellMinWidth: shell.minWidth,
          shellMinHeight: shell.minHeight,
          shellResizable: shell.resizable,
        }),
  })
}

function asSandboxRecord(row: SandboxListing, store: PluginStoreService): DbRecord {
  return omitEmpty({
    ...withOfficial(row),
    title: row.name,
    sandbox: true,
    sandboxPath: store.sandboxPath(row.id),
    hasHost: row.hasHost,
    hasWeb: row.hasWeb,
    headless: row.headless === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  })
}

function mergeLifecycle(
  installed: StoreListing | undefined,
  sandbox: SandboxListing | undefined,
  store: PluginStoreService,
): DbRecord {
  const builtin = Boolean(installed?.builtin || sandbox?.builtin)
  const official = builtin
    ? { builtin: true, author: BIU_OFFICIAL_NAME, authorUrl: BIU_GITHUB, createdBy: BIU_OFFICIAL, updatedBy: [BIU_OFFICIAL] }
    : {}
  const canManagePackage = !builtin || store.viewerIsSuperAdmin?.() !== false
  if (installed && sandbox) {
    return omitEmpty({
      ...asInstalledRecord(installed, store),
      name: sandbox.name,
      title: sandbox.name,
      blurb: sandbox.blurb,
      sandbox: true,
      sandboxPath: store.sandboxPath(sandbox.id),
      updatedAt: Math.max(installed.updatedAt, sandbox.updatedAt),
      ...official,
      canManagePackage,
    })
  }
  if (installed) return { ...asInstalledRecord(installed, store), ...official, ...(canManagePackage ? { canManagePackage } : {}) }
  if (sandbox) return { ...asSandboxRecord(sandbox, store), ...official, ...(canManagePackage ? { canManagePackage } : {}) }
  throw new Error('empty plugin row')
}

export function pluginsCollection(store: PluginStoreService): CollectionSpec {
  const list = async () => {
    const [installed, sandboxes] = await Promise.all([store.list(), store.listSandboxes()])
    const ids = new Set([...installed.map((row) => row.id), ...sandboxes.map((row) => row.id)])
    const byInstalled = new Map(installed.map((row) => [row.id, row]))
    const bySandbox = new Map(sandboxes.map((row) => [row.id, row]))
    return [...ids]
      .sort()
      .map((id) => mergeLifecycle(byInstalled.get(id), bySandbox.get(id), store))
  }
  const find = async (id: string) => {
    const row = (await list()).find((item) => item.id === id) ?? null
    if (!row) return null
    return { ...row, readme: await store.readReadme(id) }
  }
  return {
    id: 'plugins',
    path: '/plugins',
    label: '插件',
    view: {
      moduleId: 'plugins',
      route: '/plugins',
      title: '插件',
      inspector: true,
      blurb: '这是插件（可安装的小程序），不是代理。用户说「再开一个 agent」请去 /agents db_create，不要在这张表 create。云端空间仅支持纯前端插件（web/index.tsx，禁止非内置 host 服务端代码，后端能力请用远程 MCP）；本机桌面空间支持完整 host + web 全栈插件。已安装（.plugin）和沙箱（.plugin-dev）同一张表。列表 db_list /plugins；sandboxPath 是源码绝对路径，pluginPath 是安装产物绝对路径，Session 绑定其他项目时也按这两个字段找代码。README 用 db_content /plugins/<id>。页面块插件先读介绍里的「示例写法」再写 :::editorBlock。name 等只读（标签仍可写）。不能 db_create。窗口尺寸看 shellWidth/shellHeight。codeVersion 是已安装 host.js+web.js 的内容短哈希，和加载 URL 的 v 参数相同。安装与热更新：先 db_action path=/plugins/<插件id> action=sandbox 建 .plugin-dev/<id>/（记录可以还不存在，支持直接传 args.webJs 或 args.files 写代码），后续读写修改沙箱文件请用 db_action 的 sandbox_files / read_file / write_file（不要用 db_file，云端无 bash/fs_write 时也不要要求挂宿主机 MCP）；首次安装调 action=pack，已安装插件修改代码后直接调 action=repack 打包并热更新（无需先 uninstall）。pack/repack 会自动执行 web 插件契约校验（检查 export const inject、registerBlock 的 kind/plugin/View 字段及 View({ data, update, writable }) props）。sandbox 时 args.scope 与 db_create 相同：personal 私人（默认）、workspace 空间、shared 公开链接、local 本机。不要直写 .plugin。start=打开已安装插件窗口（when：installed 且未 running）；stop=关掉运行中的插件（when：installed 且 running）；uninstall=停止运行并删除已安装的 .plugin/<id>/（when：installed，和安装互斥）。沙箱还在则这行还在并改显示安装。',
      order: 30,
      icon: 'puzzle-piece',
    },
    records: { update: false, create: false, delete: true },
    schema: {
      contentField: 'readme',
      contentBackend: 'editorContent',
      columns: [
        'title',
        'blurb',
        'installed',
        'sandbox',
        'sandboxPath',
        'pluginPath',
        'activationScope',
        'running',
        'enabled',
        'createdBy',
        'updatedBy',
        'bytes',
        'shellWidth',
        'shellHeight',
        'hasHost',
        'hasWeb',
        'codeVersion',
        'headless',
      ],
      fields: {
        title: { type: 'string', label: '标题' },
        blurb: { type: 'string', label: '简介' },
        builtin: { type: 'boolean', label: '内置' },
        installed: { type: 'boolean', label: '已安装' },
        sandbox: { type: 'boolean', label: '沙箱' },
        sandboxPath: { type: 'string', label: '源码路径' },
        pluginPath: { type: 'string', label: '安装路径' },
        activationScope: { type: 'string', label: '启用范围' },
        enabled: { type: 'boolean', label: '已打开' },
        running: { type: 'boolean', label: '运行中' },
        bytes: { type: 'number', label: '大小' },
        createdAt: { type: 'datetime', label: '创建时间' },
        updatedAt: { type: 'datetime', label: '更新时间' },
        lastRunAt: { type: 'datetime', label: '上次运行' },
        hasHost: { type: 'boolean', label: 'Host' },
        hasWeb: { type: 'boolean', label: 'Web' },
        codeVersion: { type: 'string', label: '代码版本' },
        headless: { type: 'boolean', label: '无头' },
        shellWidth: { type: 'number', label: '窗口宽' },
        shellHeight: { type: 'number', label: '窗口高' },
        shellMinWidth: { type: 'number', label: '最小宽' },
        shellMinHeight: { type: 'number', label: '最小高' },
        shellResizable: { type: 'boolean', label: '可缩放' },
        readme: { type: 'file', label: '介绍', writable: true },
      },
    },
    list,
    get: find,
    update: async (id, patch, options) => {
      const extra = Object.keys(patch).filter((key) => key !== 'readme')
      if (extra.length) throw new Error(`plugin fields not writable: ${extra.join(', ')}`)
      if ('readme' in patch) await store.writeReadme(id, String(patch.readme ?? ''), options)
      return (await find(id)) ?? (() => {
        throw new Error(`unknown plugin: ${id}`)
      })()
    },
    remove: async (query) => {
      const ids = query.ids ?? []
      for (const id of ids) await store.destroy(id)
      return ids
    },
    actions: [
      {
        id: 'sandbox',
        label: '开沙箱',
        for: 'agent',
        placement: [],
        allowMissing: true,
        requiredAction: 'resource:read',
        description: PLUGIN_SANDBOX_DESCRIPTION,
        parameters: {
          type: 'object',
          description: PLUGIN_SANDBOX_DESCRIPTION,
          properties: PLUGIN_SANDBOX_PROPERTIES,
          required: ['name'],
        },
        run: async (id, _record, args = {}) => store.initSandbox(createArgs({ ...args, id })),
      },
      {
        id: 'sandbox_files',
        label: '列出沙箱文件',
        for: 'agent',
        placement: [],
        when: { sandbox: true },
        requiredAction: 'resource:read',
        description: PLUGIN_SANDBOX_FILES_DESCRIPTION,
        parameters: { type: 'object', description: PLUGIN_SANDBOX_FILES_DESCRIPTION, properties: {} },
        run: async (id) => store.listSandboxFiles(id),
      },
      {
        id: 'read_file',
        label: '读沙箱文件',
        for: 'agent',
        placement: [],
        when: { sandbox: true },
        requiredAction: 'resource:read',
        description: PLUGIN_READ_FILE_DESCRIPTION,
        parameters: {
          type: 'object',
          description: PLUGIN_READ_FILE_DESCRIPTION,
          properties: {
            file: {
              type: 'string',
              description: '沙箱内相对路径，如 web/index.tsx、web/PollCard.tsx、manifest.json、package.json',
            },
          },
          required: ['file'],
        },
        run: async (id, _record, args = {}) => store.readSandboxFile(id, String(args.file ?? '')),
      },
      {
        id: 'write_file',
        label: '写沙箱文件',
        for: 'agent',
        placement: [],
        when: { sandbox: true, canManagePackage: true },
        requiredAction: 'resource:update',
        description: PLUGIN_WRITE_FILE_DESCRIPTION,
        parameters: {
          type: 'object',
          description: PLUGIN_WRITE_FILE_DESCRIPTION,
          properties: {
            file: {
              type: 'string',
              description: '沙箱内相对路径，如 web/index.tsx、web/PollCard.tsx、web/style.css、package.json、manifest.json',
            },
            content: {
              type: 'string',
              description: '要写入的完整 UTF-8 文件内容（delete 为 true 时可省略）',
            },
            delete: {
              type: 'boolean',
              description: '可选，true 时删除该沙箱文件（禁止删除 manifest.json）',
            },
          },
          required: ['file'],
        },
        run: async (id, _record, args = {}) =>
          store.writeSandboxFile(id, String(args.file ?? ''), {
            content: args.content != null ? String(args.content) : undefined,
            delete: args.delete === true,
          }),
      },
      {
        id: 'start',
        label: '运行',
        when: { installed: true, running: false },
        description: '为当前账号在这个空间加载已安装插件（无头则只挂 host）。别人的加载状态互不影响。when：installed 且未 running。不要对纯沙箱、未 pack 的行调用。',
        requiredAction: 'resource:read',
        run: async (id) => {
          await store.openPlugin(id)
        },
      },
      {
        id: 'stop',
        label: '停止',
        when: { installed: true, running: true },
        description: '停止当前账号在这个空间加载的插件。别人如果还在用，他们的加载不受影响。when：installed 且 running。',
        requiredAction: 'resource:read',
        run: async (id) => {
          await store.close(id)
        },
      },
      {
        id: 'pack',
        label: '安装',
        when: { sandbox: true, installed: false, canManagePackage: true },
        description: PLUGIN_PACK_DESCRIPTION,
        requiredAction: 'resource:update',
        parameters: { type: 'object', description: PLUGIN_PACK_DESCRIPTION, properties: {} },
        run: async (id) => store.pack(id),
      },
      {
        id: 'repack',
        label: '热更新打包',
        for: 'agent',
        placement: [],
        when: { sandbox: true, installed: true, canManagePackage: true },
        description: PLUGIN_REPACK_DESCRIPTION,
        requiredAction: 'resource:update',
        parameters: { type: 'object', description: PLUGIN_REPACK_DESCRIPTION, properties: {} },
        run: async (id) => store.pack(id),
      },
      {
        id: 'uninstall',
        label: '卸载',
        tone: 'danger',
        confirm: '确定卸载？会停止所有成员的运行，并删掉已安装的代码。沙箱源码还在的话可以再安装。',
        when: { installed: true, canManagePackage: true },
        description: '停止运行并删除 .plugin/<id>/。已安装才显示，和安装互斥。沙箱 .plugin-dev/<id>/ 还在的话行不会消失，installed 变 false，动作列改显示安装。内置插件只有超级管理员能卸，非内置插件需要管理/删除权限，会停止所有成员的运行。',
        requiredAction: 'resource:delete',
        run: async (id) => {
          await store.uninstall(id)
        },
      },
    ],
  }
}
