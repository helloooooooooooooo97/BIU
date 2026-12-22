import {
  createTranslator,
  ensureNamespaceLoaded,
  getLocale,
  registerSyncNamespace,
  type Locale,
} from '@biu/public-i18n'
import { fsSharedZhCN } from './zh-CN.ts'
import { fsSharedEnUS } from './en-US.ts'

export const FS_SHARED_NAMESPACE = 'fs-shared'

// Register synchronously (no dynamic import) because isomorphic shared modules
// (`fields.ts`, `column-summary.ts`) are bundled into IIFE Web Workers (`table-compute.worker.ts`)
// where Rollup does not support code-splitting chunks.
registerSyncNamespace(FS_SHARED_NAMESPACE, {
  'zh-CN': fsSharedZhCN,
  'en-US': fsSharedEnUS,
})

export const fsSharedT = createTranslator(FS_SHARED_NAMESPACE)

export function ensureFsSharedLocaleLoaded(locale: Locale = getLocale()): Promise<boolean> {
  return ensureNamespaceLoaded(FS_SHARED_NAMESPACE, locale)
}

const BUILTIN_FIELD_ZH_DEFAULTS: Record<string, string> = {
  id: 'ID',
  title: '标题',
  createdAt: '创建时间',
  updatedAt: '更新时间',
  content: '内容',
  emoji: '图标',
  tag: '标签',
  parentId: '父级',
  sortOrder: '手动顺序',
  dependsOn: '依赖',
  createdBy: '创建人',
  updatedBy: '编辑人',
  views: '内容视图',
  propViews: '属性视图',
  layouts: '全局视图',
  actions: '动作',
  shareScope: '分享',
  shareRole: '权限',
  notes: '正文',
  body: '摘要',
  kind: '类型',
  read: '已读',
  href: '跳转',
  sourceKey: '来源',
  fieldCount: '字段',
  stampCount: '引用',
  fields: '属性',
  table: '来源表',
  tablePath: '表路径',
  sourceId: '记录',
  sourcePath: '原路径',
  tagId: '标签',
  whenToUse: '何时使用',
  activationScope: '启用范围',
  enabled: '已启用',
  source: '来源',
  files: '文件包',
  existingFiles: '已有文件',
  viewId: '视图 ID',
  mode: '呈现',
  locked: '锁定配置',
  sortField: '排序字段',
  sortDir: '升降序',
  sorts: '排序',
  query: '搜索',
  groupBy: '分组',
  groupConfig: '分组配置',
  tree: '树形',
  wrap: '换行',
  truncate: '截断',
  rowNumbers: '序号',
  freezeTitle: '冻结标题列',
  freezeUntil: '冻结至此列',
  pageSize: '每页',
  rank: '顺序',
  columns: '列',
  filters: '筛选',
  filterTree: '筛选树',
  columnSummaries: '列统计',
  columnViews: '属性视图',
  sandboxViews: '表级沙箱视图',
  detailViews: '详情内容模板',
  detailPropViews: '详情属性模板',
  detailLayouts: '详情布局模板',
  defaultDetailLayoutId: '默认详情布局',
  status: '状态',
  builtin: '内置',
  command: '命令',
  args: '参数',
  env: '环境变量',
  url: '地址',
  headers: '请求头',
  cwd: '工作目录',
  serverName: '服务器名',
  serverVersion: '版本',
  toolCount: '可用工具',
  totalToolCount: '工具总数',
  allowedTools: '仅允许',
  disabledTools: '禁用',
  error: '错误',
  transport: '传输',
  targetPath: '目标文档',
  threadId: '批注串',
  anchor: '锚点',
  author: '作者',
  avatar: '头像',
  email: '登录邮箱',
  role: '角色',
  membershipKind: '成员类型',
  lastActiveAt: '最近活跃',
  joinedAt: '加入时间',
  topic: '主题',
  accessMode: '通用访问',
  peerName: '私聊对象',
  memberCount: '成员数',
  agentCount: 'Agent 数',
  unreadCount: '未读数',
  mentionCount: '@未读',
  lastMessageText: '最近消息',
  lastMessageAt: '最近活跃',
  events: '会话',
  eventCount: '事件数',
  projectPath: '项目路径',
  model: '模型',
  provider: '服务商',
  systemPrompt: '系统提示',
  agentMode: '模式',
  extraTools: '额外工具',
  autoCompactInputTokens: '自动压缩上限',
  mascotName: '形象',
  mascotShape: '外形',
  mascotColor: '颜色',
  mascotEye: '眼睛',
  collection: '集合',
  pageId: '记录',
  blockId: '块 id',
  blockKind: '类型',
  plugin: '插件',
  blurb: '简介',
  installed: '已安装',
  sandbox: '沙箱',
  sandboxPath: '源码路径',
  pluginPath: '安装路径',
  running: '运行中',
  bytes: '大小',
  lastRunAt: '上次运行',
  codeVersion: '代码版本',
  versionLabel: '当前版本',
  latestVersion: '最新哈希',
  latestVersionLabel: '最新版本',
  pinnedVersion: '锁定版本',
  versionCount: '版本数',
  sourceSnapshotCount: '源码快照数',
  detached: '独立快照',
  publicPlugin: '公共插件',
  publicVersionCount: '公开版本数',
  takedown: '已合规下架',
  takedownReason: '下架原因',
  headless: '无头',
  readme: '介绍',
  deletedAt: '删除时间',
  fileList: '已有文件',
  allow: '仅允许',
  deny: '禁用',
  data: '属性',
}

/** Collection-specific alternate Chinese default labels for shared field keys (`title`, `body`, etc.). */
const FIELD_ALT_ZH_LABEL_KEYS: Record<string, Record<string, string>> = {
  title: {
    名字: 'builtinField.title.name',
    频道名称: 'builtinField.title.channelName',
    空间昵称: 'builtinField.title.workspaceNickname',
    服务器: 'builtinField.title.server',
    视图: 'collection.views',
    标签: 'collection.tags',
    摘要: 'builtinField.body',
  },
  description: { 何时使用: 'builtinField.whenToUse' },
  body: { 内容: 'builtinField.bodyContent' },
  content: { 近期聊天记录: 'builtinField.recentMessages' },
  parentId: { 父批注: 'builtinField.parentComment' },
  createdBy: { 创建者: 'builtinField.createdBy' },
  enabled: { 已打开: 'builtinField.enabled' },
  table: { 来源: 'builtinField.source' },
  shareScope: { 可见范围: 'builtinField.shareScope' },
}

/**
 * Localize a built-in schema field label when the stored label matches a known system Chinese default
 * (or is empty), preserving any user-customized label.
 */
export function localizeBuiltinFieldLabel(key: string, rawLabel?: string, locale?: Locale): string {
  const trimmed = String(rawLabel ?? '').trim()
  const opts = locale ? { locale } : undefined
  const altKey = trimmed ? FIELD_ALT_ZH_LABEL_KEYS[key]?.[trimmed] : undefined
  if (altKey) return fsSharedT(altKey, undefined, opts)
  const zhDefault = BUILTIN_FIELD_ZH_DEFAULTS[key]
  if (zhDefault && (!trimmed || trimmed === zhDefault)) {
    return fsSharedT(`builtinField.${key}`, undefined, opts)
  }
  return trimmed || key
}

const BUILTIN_ACTION_ZH_KEYS: Record<string, string> = {
  添加: 'builtinAction.add',
  删除: 'builtinAction.delete',
  恢复: 'builtinAction.restore',
  启用: 'builtinAction.enable',
  停用: 'builtinAction.disable',
  运行: 'builtinAction.start',
  停止: 'builtinAction.stop',
  安装: 'builtinAction.install',
  卸载: 'builtinAction.uninstall',
  移除: 'builtinAction.remove',
  会话: 'builtinAction.chat',
  邀请成员: 'builtinAction.invite',
  命名: 'builtinAction.rename',
  发消息: 'builtinAction.send',
  发送消息: 'builtinAction.sendMessage',
  读取消息: 'builtinAction.readMessages',
  读取附件: 'builtinAction.readAttachment',
  搜索消息: 'builtinAction.searchMessages',
  标记已读: 'builtinAction.markRead',
  检查: 'builtinAction.inspect',
  查询: 'builtinAction.query',
  进度: 'builtinAction.progress',
  压缩上下文: 'builtinAction.compact',
  清空上下文: 'builtinAction.clear',
  检索历史: 'builtinAction.retrieve',
  上下文占用: 'builtinAction.status',
  开沙箱: 'builtinAction.openSandbox',
  列出沙箱文件: 'builtinAction.listSandbox',
  读沙箱文件: 'builtinAction.readSandbox',
  写沙箱文件: 'builtinAction.writeSandbox',
  热更新打包: 'builtinAction.pack',
  查看版本与源码快照: 'builtinAction.versions',
  '按版本安装/切换': 'builtinAction.installVersion',
  移除副本: 'builtinAction.removeCopy',
  回溯源码快照: 'builtinAction.rollbackSource',
  合规强制下架: 'builtinAction.takedown',
  解除合规下架: 'builtinAction.liftTakedown',
  '从 GitHub 导入插件': 'builtinAction.importGithub',
  投稿申请为公共插件: 'builtinAction.submitPublic',
  预览资产: 'builtinAction.previewAssets',
  清理资产: 'builtinAction.cleanAssets',
  资产观察期: 'builtinAction.assetGrace',
}

/** Localize a host-registered system action button label (`添加`, `删除`, `恢复`, `启用`, etc.). */
export function localizeBuiltinActionLabel(
  actionId: string,
  rawLabel?: string,
  locale?: Locale,
): string {
  const trimmed = String(rawLabel ?? '').trim()
  const opts = locale ? { locale } : undefined
  const key = trimmed ? BUILTIN_ACTION_ZH_KEYS[trimmed] : undefined
  if (key) return fsSharedT(key, undefined, opts)
  return trimmed || actionId
}

const DEFAULT_RECORD_TITLE_KEYS: Record<string, string> = {
  未命名页面: 'defaultTitle.untitledPage',
  未命名标签: 'defaultTitle.untitledTag',
  未命名帖子: 'defaultTitle.untitledPost',
  未命名副本: 'defaultTitle.untitledCopy',
  未命名: 'defaultTitle.untitled',
  空间群: 'defaultTitle.workspaceChannel',
}

/**
 * Localize exact system-generated placeholder titles (`未命名页面`, `空间群`, etc.) while keeping
 * any user-authored title untouched.
 */
export function localizeDefaultRecordTitle(rawTitle: string, locale?: Locale): string {
  const trimmed = String(rawTitle ?? '').trim()
  const key = trimmed ? DEFAULT_RECORD_TITLE_KEYS[trimmed] : undefined
  if (key) return fsSharedT(key, undefined, locale ? { locale } : undefined)
  return rawTitle
}

const KNOWN_SEED_VIEW_KEYS: Record<string, string> = {
  数据目录: 'collection.dataCatalog',
  全部数据: 'collection.allData',
  全部页面: 'collection.allPages',
  空间成员: 'collection.memberSeed.member',
  外部成员: 'collection.memberSeed.external',
  临时访客: 'collection.memberSeed.guest',
  默认视图: 'defaultView.default',
  新视图: 'defaultView.new',
}

const SYSTEM_COLLECTION_BY_ZH = new Map<string, string>([
  ['页面', 'collection.pages'],
  ['代理', 'collection.agents'],
  ['会话', 'collection.agents'],
  ['频道', 'collection.channels'],
  ['聊天', 'collection.channels'],
  ['插件', 'collection.plugins'],
  ['通知', 'collection.notices'],
  ['技能', 'collection.skills'],
  ['MCP', 'collection.mcp'],
  ['数据', 'collection.data'],
  ['视图', 'collection.views'],
  ['标签', 'collection.tags'],
  ['成员', 'collection.workspaceMembers'],
  ['组件', 'collection.editorBlocks'],
  ['编辑块', 'collection.editorBlocks'],
  ['页面块', 'collection.editorBlocks'],
  ['批注', 'collection.comments'],
  ['回收站', 'collection.trash'],
  ['数据目录', 'collection.dataCatalog'],
])

type BuiltinEnumRule = {
  required: readonly string[]
  labels: Readonly<Record<string, string>>
  literalLabels?: Readonly<Record<string, string>>
}

const BUILTIN_ENUM_RULES: readonly BuiltinEnumRule[] = [
  {
    required: ['channel', 'dm', 'announcement', 'forum'],
    labels: {
      channel: 'builtinEnum.channelKind.channel',
      dm: 'builtinEnum.channelKind.dm',
      announcement: 'builtinEnum.channelKind.announcement',
      forum: 'builtinEnum.channelKind.forum',
    },
  },
  {
    required: ['private', 'workspace'],
    labels: {
      private: 'builtinEnum.accessMode.private',
      workspace: 'builtinEnum.accessMode.workspace',
    },
  },
  {
    required: ['私人', '共享'],
    labels: {
      私人: 'authz.scope.personal',
      共享: 'authz.scope.shared',
      空间: 'authz.scope.workspace',
    },
  },
  {
    required: ['open', 'resolved'],
    labels: {
      open: 'builtinEnum.commentStatus.open',
      resolved: 'builtinEnum.commentStatus.resolved',
    },
  },
  {
    required: ['idle', 'connecting', 'ready', 'error'],
    labels: {
      idle: 'builtinEnum.mcpStatus.idle',
      connecting: 'builtinEnum.mcpStatus.connecting',
      ready: 'builtinEnum.mcpStatus.ready',
      error: 'builtinEnum.mcpStatus.error',
    },
  },
  {
    required: ['waiting', 'working', 'error', 'review', 'idle'],
    labels: {
      waiting: 'builtinEnum.agentActivityState.waiting',
      working: 'builtinEnum.agentActivityState.working',
      error: 'builtinEnum.agentActivityState.error',
      review: 'builtinEnum.agentActivityState.review',
      idle: 'builtinEnum.agentActivityState.idle',
    },
  },
  {
    required: ['approval', 'task', 'session', 'channel', 'system'],
    labels: {
      approval: 'builtinEnum.noticeKind.approval',
      task: 'builtinEnum.noticeKind.task',
      session: 'builtinEnum.noticeKind.session',
      channel: 'builtinEnum.noticeKind.channel',
      system: 'builtinEnum.noticeKind.system',
    },
  },
  {
    required: ['owner', 'admin', 'member', 'viewer'],
    labels: {
      owner: 'builtinEnum.memberRole.owner',
      admin: 'builtinEnum.memberRole.admin',
      member: 'builtinEnum.memberRole.member',
      viewer: 'builtinEnum.memberRole.viewer',
    },
  },
  {
    required: ['online', 'active', 'expired'],
    labels: {
      online: 'builtinEnum.memberStatus.online',
      active: 'builtinEnum.memberStatus.active',
      expired: 'builtinEnum.memberStatus.expired',
    },
  },
  {
    required: ['member', 'external', 'guest'],
    labels: {
      member: 'builtinEnum.membershipKind.member',
      external: 'builtinEnum.membershipKind.external',
      guest: 'builtinEnum.membershipKind.guest',
    },
  },
  {
    required: ['standard', 'file', 'minimal'],
    labels: {
      standard: 'builtinEnum.agentMode.standard',
      file: 'builtinEnum.agentMode.file',
      minimal: 'builtinEnum.agentMode.minimal',
    },
  },
  {
    required: ['deepseek', 'openai', 'anthropic'],
    labels: {},
    literalLabels: {
      deepseek: 'DeepSeek',
      openai: 'OpenAI',
      anthropic: 'Anthropic',
    },
  },
  {
    required: ['asc', 'desc'],
    labels: {
      asc: 'builtinEnum.sortDir.asc',
      desc: 'builtinEnum.sortDir.desc',
    },
  },
]

function matchesEnumRule(values: readonly string[], required: readonly string[]): boolean {
  if (values.length < required.length) return false
  return required.every((item) => values.includes(item))
}

/**
 * Localize built-in system select enum values (e.g. channel `kind`, workspace member `role`/`status`,
 * comment `status`, MCP `status`, notice `kind`, agent `agentMode`, overview `table` names) while
 * leaving user-defined custom select options untouched.
 */
export function localizeBuiltinEnumLabel(
  field: { enum?: readonly string[]; enumLabels?: Readonly<Record<string, string>>; label?: string } | undefined,
  rawKey: string,
  locale?: Locale,
): string | undefined {
  const key = String(rawKey ?? '')
  if (!key || !field?.enum?.length) return undefined
  const opts = locale ? { locale } : undefined
  for (const rule of BUILTIN_ENUM_RULES) {
    if (!matchesEnumRule(field.enum, rule.required)) continue
    const literal = rule.literalLabels?.[key]
    if (literal) return literal
    const i18nKey = rule.labels[key]
    if (i18nKey) return fsSharedT(i18nKey, undefined, opts)
  }
  const colKey = SYSTEM_COLLECTION_BY_ZH.get(key)
  if (colKey) {
    const label = String(field.label ?? '').trim()
    const isSourceTableField = label === '来源表' || label === '来源' || label === 'Source table' || label === 'Source'
    if (isSourceTableField || field.enum.filter((item) => SYSTEM_COLLECTION_BY_ZH.has(item)).length >= 2) {
      return fsSharedT(colKey, undefined, opts)
    }
  }
  return undefined
}

/**
 * Localize built-in seeded view names (`全部页面`, `全部代理`, `数据目录`, `空间成员`, `默认视图`, etc.)
 * while leaving user-renamed views untouched.
 */
export function localizeSeededViewName(
  storedName: string | undefined | null,
  collectionPath?: string,
  viewId?: string,
  locale?: Locale,
): string {
  const named = String(storedName ?? '').trim()
  const opts = locale ? { locale } : undefined
  if (named) {
    const known = KNOWN_SEED_VIEW_KEYS[named]
    if (known) return fsSharedT(known, undefined, opts)
    if (named.startsWith('全部')) {
      const rest = named.slice(2).trim()
      const colKey = SYSTEM_COLLECTION_BY_ZH.get(rest)
      if (colKey) {
        return fsSharedT('collection.allPrefix', { name: fsSharedT(colKey, undefined, opts) }, opts)
      }
      if (!rest && collectionPath) {
        return fsSharedT('collection.allPrefix', { name: localizeSystemCollectionName(collectionPath, undefined, locale) }, opts)
      }
    }
    return named
  }
  if (collectionPath) {
    const colLabel = localizeSystemCollectionName(collectionPath, undefined, locale)
    if (String(viewId ?? '').trim() === 'all') {
      return fsSharedT('collection.allPrefix', { name: colLabel }, opts)
    }
    return colLabel
  }
  return ''
}

const BUILTIN_FIELD_DESC_KEYS = new Set(['shareScope', 'shareRole', 'tag', 'views', 'propViews', 'layouts'])

/**
 * Localize a built-in schema field description when the field key is a standard system field
 * whose schema description is the Chinese host default.
 */
export function localizeBuiltinFieldDescription(key: string, rawDescription?: string, locale?: Locale): string {
  const trimmed = String(rawDescription ?? '').trim()
  if (!trimmed) return ''
  if (BUILTIN_FIELD_DESC_KEYS.has(key) && /[\u4e00-\u9fff]/.test(trimmed)) {
    return fsSharedT(`builtinFieldDesc.${key}`, undefined, { fallback: trimmed, ...(locale ? { locale } : {}) })
  }
  return trimmed
}

const SYSTEM_COLLECTION_KEYS: Record<string, { key: string; zhDefault: string }> = {
  '/pages': { key: 'collection.pages', zhDefault: '页面' },
  '/agents': { key: 'collection.agents', zhDefault: '代理' },
  '/channels': { key: 'collection.channels', zhDefault: '频道' },
  '/plugins': { key: 'collection.plugins', zhDefault: '插件' },
  '/notices': { key: 'collection.notices', zhDefault: '通知' },
  '/skills': { key: 'collection.skills', zhDefault: '技能' },
  '/mcp': { key: 'collection.mcp', zhDefault: 'MCP' },
  '/data': { key: 'collection.data', zhDefault: '数据' },
  '/views': { key: 'collection.views', zhDefault: '视图' },
  '/tags': { key: 'collection.tags', zhDefault: '标签' },
  '/workspace-members': { key: 'collection.workspaceMembers', zhDefault: '成员' },
  '/editor-blocks': { key: 'collection.editorBlocks', zhDefault: '组件' },
  '/comments': { key: 'collection.comments', zhDefault: '批注' },
  '/trash': { key: 'collection.trash', zhDefault: '回收站' },
}

export function localizeSystemCollectionName(path: string, rawLabel?: string, locale?: Locale): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  const trimmed = String(rawLabel ?? '').trim()
  const entry = SYSTEM_COLLECTION_KEYS[normalized]
  if (
    entry &&
    (!trimmed ||
      trimmed === entry.zhDefault ||
      trimmed === normalized.slice(1) ||
      (normalized === '/editor-blocks' && trimmed === '编辑块'))
  ) {
    return fsSharedT(entry.key, undefined, locale ? { locale } : undefined)
  }
  return trimmed || normalized.replace(/^\//, '') || fsSharedT('collection.defaultNoun', undefined, locale ? { locale } : undefined)
}
