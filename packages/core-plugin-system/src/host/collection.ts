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
    versionLabel: row.versionLabel,
    latestVersion: row.latestVersion,
    latestVersionLabel: row.latestVersionLabel,
    pinnedVersion: row.pinnedVersion,
    versionCount: row.versionCount,
    sourceSnapshotCount: row.sourceSnapshotCount,
    detached: row.detached === true,
    publicPlugin: row.publicPlugin === true,
    publicVersionCount: row.publicVersionCount,
    takedown: row.takedown === true,
    takedownReason: row.takedownReason,
    headless: row.headless === true,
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

async function mergeLifecycleAsync(
  installed: StoreListing | undefined,
  sandbox: SandboxListing | undefined,
  store: PluginStoreService,
): Promise<DbRecord> {
  const builtin = Boolean(installed?.builtin || sandbox?.builtin)
  const official = builtin
    ? { builtin: true, author: BIU_OFFICIAL_NAME, authorUrl: BIU_GITHUB, createdBy: BIU_OFFICIAL, updatedBy: [BIU_OFFICIAL] }
    : {}
  const targetId = installed?.id ?? sandbox?.id ?? ''
  const canManagePackage =
    !installed?.detached &&
    (!builtin
      ? targetId
        ? (typeof store.viewerCanManageSourceAsync === 'function'
            ? await store.viewerCanManageSourceAsync(targetId)
            : store.viewerCanManageSource?.(targetId)) !== false
        : true
      : (typeof store.viewerIsSuperAdminAsync === 'function'
          ? await store.viewerIsSuperAdminAsync()
          : store.viewerIsSuperAdmin?.()) !== false)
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
    return Promise.all(
      [...ids]
        .sort()
        .map((id) => mergeLifecycleAsync(byInstalled.get(id), bySandbox.get(id), store)),
    )
  }
  const find = async (id: string) => {
    let row: DbRecord | null = null
    if (typeof store.getInstalledPlugin === 'function' && typeof store.getSandboxSummary === 'function') {
      const [installed, sandbox] = await Promise.all([
        store.getInstalledPlugin(id),
        store.getSandboxSummary(id),
      ])
      if (!installed && !sandbox) return null
      row = await mergeLifecycleAsync(installed ?? undefined, sandbox ?? undefined, store)
    } else {
      row = (await list()).find((item) => item.id === id) ?? null
      if (!row) return null
    }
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
      blurb: '这是插件（可安装的小程序），不是代理。用户说「再开一个 agent」请去 /agents db_create，不要在这张表 create。云端空间仅支持纯前端插件（web/index.tsx，禁止非内置 host 服务端代码，后端能力请用远程 MCP）；本机桌面空间支持完整 host + web 全栈插件。已安装（.plugin）和沙箱（.plugin-dev）同一张表。列表 db_list /plugins；sandboxPath 是源码绝对路径，pluginPath 是安装产物绝对路径，Session 绑定其他项目时也按这两个字段找代码。README 用 db_content /plugins/<id>。页面块插件先读介绍里的「示例写法」再写 :::editorBlock。name 等只读（标签仍可写）。不能 db_create。codeVersion 是已安装 host.js+web.js 的内容短哈希，和加载 URL 的 v 参数相同。安装与热更新：先 db_action path=/plugins/<插件id> action=sandbox 建 .plugin-dev/<id>/（记录可以还不存在，支持直接传 args.webJs 或 args.files 写代码），后续读写修改沙箱文件请用 db_action 的 sandbox_files / read_file / write_file（不要用 db_file，云端无 bash/fs_write 时也不要要求挂宿主机 MCP）；首次安装调 action=pack，已安装插件修改代码后直接调 action=repack 打包并热更新（无需先 uninstall）。pack/repack 会自动执行 web 插件契约校验（检查 export const inject、registerBlock 的 kind/plugin/View 字段及 View({ data, update, writable }) props）。sandbox 时 args.scope 与 db_create 相同：personal 私人（默认）、workspace 空间、shared 公开链接、local 本机。不要直写 .plugin。start=运行已安装插件并在工作台打开标签页（when：installed 且未 running）；stop=停用运行中的插件并关闭其标签页（when：installed 且 running）；uninstall=停止运行并删除已安装的 .plugin/<id>/（when：installed，和安装互斥）。沙箱还在则这行还在并改显示安装。',
      order: 30,
      icon: 'puzzle-piece',
    },
    records: { update: false, create: false, delete: true },
    schema: {
      builtins: ['appearance', 'tag', 'audit', 'recordViews'],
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
        versionLabel: { type: 'string', label: '当前版本' },
        latestVersion: { type: 'string', label: '最新哈希' },
        latestVersionLabel: { type: 'string', label: '最新版本' },
        pinnedVersion: { type: 'string', label: '锁定版本' },
        versionCount: { type: 'number', label: '版本数' },
        sourceSnapshotCount: { type: 'number', label: '源码快照数' },
        detached: { type: 'boolean', label: '独立快照' },
        publicPlugin: { type: 'boolean', label: '公共插件' },
        publicVersionCount: { type: 'number', label: '公开版本数' },
        takedown: { type: 'boolean', label: '已合规下架' },
        takedownReason: { type: 'string', label: '下架原因' },
        headless: { type: 'boolean', label: '无头' },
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
      for (const id of ids) {
        const row = (await find(id)) as DbRecord | null
        if (row?.detached === true) {
          await store.uninstallMyInstall(id)
        } else {
          await store.destroy(id)
        }
      }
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
        confirm: '确定卸载发布版本？会删掉 .plugin/<id>/（已安装并锁定快照的其他用户仍可继续运行其独立版本）；沙箱源码还在的话可以再安装。',
        when: { installed: true, canManagePackage: true },
        description: '删除已发布的 .plugin/<id>/。已安装并锁定不可变版本的其他用户仍可继续运行其独立快照；沙箱 .plugin-dev/<id>/ 还在的话行不会消失。内置插件只有超级管理员能卸。',
        requiredAction: 'resource:delete',
        run: async (id) => {
          await store.uninstall(id)
        },
      },
      {
        id: 'versions',
        label: '查看版本与源码快照',
        for: 'agent',
        placement: [],
        description: '列出插件按内容哈希归档的不可变发布版本（v1/v2...）与源码快照（s1/s2...，仅作者/超管可见），以及当前用户的锁定版本状态。',
        requiredAction: 'resource:read',
        parameters: { type: 'object', properties: {} },
        run: async (id) => store.listVersions(id),
      },
      {
        id: 'install_version',
        label: '按版本安装/切换',
        for: 'agent',
        placement: [],
        description: '为当前账号安装并锁定指定版本（支持版本号如 v1、内容哈希或 latest）。锁定后即使开发者后续改版、删除或收回权限，当前用户仍可继续正常运行该版本。',
        requiredAction: 'resource:read',
        parameters: {
          type: 'object',
          properties: {
            version: { type: 'string', description: '目标版本号（如 v1、v2）或 12 位代码哈希，留空则安装最新版本' },
          },
        },
        run: async (id, _record, args = {}) =>
          store.installVersion(id, args.version != null ? String(args.version) : undefined),
      },
      {
        id: 'uninstall_mine',
        label: '移除副本',
        tone: 'danger',
        confirm: '确定移除我的锁定副本？会停止运行并从列表移除该独立快照，不影响开发者或其他成员。',
        when: { installed: true, detached: true },
        description: '移除当前账号自己锁定的插件副本并停止运行，不影响开发者发布或其他成员。',
        requiredAction: 'resource:read',
        parameters: { type: 'object', properties: {} },
        run: async (id) => store.uninstallMyInstall(id),
      },
      {
        id: 'rollback_source',
        label: '回溯源码快照',
        for: 'agent',
        placement: [],
        when: { sandbox: true, canManagePackage: true },
        description: '将沙箱源码回溯到指定源码快照（s1 / sourceHash）或发布版本（v1 / codeHash）；回溯前自动归档当前未保存修改。',
        requiredAction: 'resource:update',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: '要回溯的快照标识，如 s1、v1 或哈希' },
            repack: { type: 'boolean', description: '可选，true 时回溯后自动重新打包' },
          },
          required: ['ref'],
        },
        run: async (id, _record, args = {}) =>
          store.rollbackSource(id, String(args.ref ?? ''), { repack: args.repack === true }),
      },
      {
        id: 'takedown',
        label: '合规强制下架',
        for: 'agent',
        placement: [],
        description: '仅超级管理员可用：立即合规强制下架该插件，停用并阻断所有用户（含已锁定独立快照）的运行与下载。',
        requiredAction: 'resource:delete',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: '可选，合规下架原因' },
          },
        },
        run: async (id, _record, args = {}) => store.takedownPlugin(id, String(args.reason ?? '')),
      },
      {
        id: 'lift_takedown',
        label: '解除合规下架',
        for: 'agent',
        placement: [],
        description: '仅超级管理员可用：解除该插件的合规强制下架状态。',
        requiredAction: 'resource:delete',
        parameters: { type: 'object', properties: {} },
        run: async (id) => store.liftTakedown(id),
      },
      {
        id: 'import_github',
        label: '从 GitHub 导入插件',
        for: 'agent',
        placement: [],
        allowMissing: true,
        requiredAction: 'resource:read',
        description:
          '从 GitHub 仓库、子目录（如 https://github.com/owner/repo/tree/main/.plugin-dev/xxx）或 Release .zip 直链拉取标准插件包并导入当前空间；支持可选 sha256 校验与自动启用。',
        parameters: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description:
                'GitHub 插件地址：支持 owner/repo、https://github.com/owner/repo/tree/<ref>/<subdir> 或 GitHub Release .zip 直链',
            },
            sha256: {
              type: 'string',
              description: '可选，64 位十六进制 SHA-256 校验和',
            },
            submitPublic: {
              type: 'boolean',
              description: '可选，true 时导入后同时提交公共插件审核',
            },
            note: {
              type: 'string',
              description: '可选，导入或投稿说明',
            },
            autoStart: {
              type: 'boolean',
              description: '可选，默认 true，导入后自动为当前账号锁定并启动',
            },
          },
          required: ['url'],
        },
        run: async (id, _record, args = {}) =>
          store.importFromGitHub({
            url: String(args.url ?? ''),
            pluginId: id && id !== 'new' && id !== 'import' ? id : undefined,
            sha256: args.sha256 != null ? String(args.sha256) : undefined,
            submitPublic: args.submitPublic === true,
            note: args.note != null ? String(args.note) : undefined,
            autoStart: args.autoStart !== false,
          }),
      },
      {
        id: 'submit_public',
        label: '投稿申请为公共插件',
        for: 'agent',
        placement: [],
        when: { installed: true, canManagePackage: true },
        description: '将指定不可变版本提交给超级管理员审核，审核通过后该版本对全站所有空间公开可安装（保留原作者署名，新版本需重新提交审核）。',
        requiredAction: 'resource:update',
        parameters: {
          type: 'object',
          properties: {
            version: { type: 'string', description: '可选，要投稿的版本号（如 v1）或 12 位哈希，默认最新版本' },
            note: { type: 'string', description: '可选，给超级管理员看的更新说明' },
          },
        },
        run: async (id, _record, args = {}) =>
          store.submitPublicPlugin(
            id,
            args.version != null ? String(args.version) : undefined,
            String(args.note ?? ''),
          ),
      },
    ],
  }
}
