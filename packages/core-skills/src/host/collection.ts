import { recordBuiltinValues, type CollectionSpec, type DbRecord } from '@biu/type-file-system'
import { createBuiltinReadOnlyError, isBuiltinSkill } from './builtin-skills.ts'
import type { SkillsService } from './index.ts'
import type { SkillImportFile, SkillRecord } from './store.ts'

function asRecord(
  skill: SkillRecord & { activationScope?: string; builtin?: boolean },
  withNotes = true,
  files: string[] = [],
): DbRecord {
  const builtin = skill.builtin === true || isBuiltinSkill(skill.id)
  return {
    id: skill.id,
    title: skill.name,
    description: skill.description,
    builtin,
    enabled: skill.enabled,
    activationScope: skill.activationScope ?? (skill.enabled ? '仅自己 · 全部代理' : '停用'),
    source: skill.source,
    notes: withNotes ? skill.notes : '',
    fileList: files.join('\n'),
    tags: skill.tags,
    ...recordBuiltinValues({
      createdAt: skill.createdAt,
      updatedAt: skill.updatedAt,
      parentId: '',
      emoji: skill.emoji,
    }),
  }
}

export function skillsCollection(skills: SkillsService): CollectionSpec {
  return {
    id: 'skills',
    path: '/skills',
    label: '技能',
    view: {
      moduleId: 'skills',
      route: '/skills',
      title: '技能',
      inspector: true,
      blurb:
        'Skill 是独立的一张表。从 GitHub 安装：db_create /skills，带 files[]（[{path, from}] 整包拷贝，from 限工作区或 /tmp）。' +
        'SKILL.md 进正文；其它路径写进 .biu/skill/<id>/。纯正文只写 notes。' +
        'source 填上游 URL。列表 db_list /skills。改名字/说明/来源/开关 db_update。正文 db_content。删除 db_delete。' +
        '额外文件用 bash 直接读写：技能目录是 .biu/skill/<id>/，已落盘的文件见记录的 fileList 字段。' +
        '本表有 enable / disable / delete 三个动作。',
      order: 50,
      icon: 'academic-cap',
    },
    records: { update: true, create: true, delete: true, allocateId: false },
    schema: {
      builtins: ['appearance', 'tag', 'order', 'audit', 'recordViews'],
      contentField: 'notes',
      contentBackend: 'editorContent',
      columns: ['title', 'description', 'source', 'activationScope', 'enabled'],
      fields: {
        title: { type: 'string', label: '名字', writable: true },
        description: {
          type: 'string',
          label: '何时使用',
          writable: true,
          description: '写清 Agent 应在什么情况下使用这个技能。',
        },
        activationScope: {
          type: 'string',
          label: '启用范围',
          writable: false,
          description: '谁启用（停用/仅自己/空间默认）以及对哪些代理生效（全部/指定/仅手动）',
        },
        enabled: { type: 'boolean', label: '已启用', writable: true },
        builtin: {
          type: 'boolean',
          label: '内置',
          writable: false,
          description: '内置只读技能，不可直接修改或删除。',
        },
        source: {
          type: 'url',
          label: '来源',
          writable: true,
          description: '上游链接，例如 GitHub 仓库或具体 SKILL.md 的 URL，用来追溯版权。',
        },
        notes: { type: 'file', label: '正文', writable: true },
        files: {
          type: 'file',
          label: '文件包',
          writable: true,
          description:
            '仅创建时用。整包：[{ path, from }] 或 { path, content }。from 是磁盘源路径（工作区或 /tmp），不要把脚本全文塞进来。没有 files 时写 notes 即纯正文。',
        },
        fileList: {
          type: 'attachment',
          label: '已有文件',
          writable: false,
          description:
            '只读。这条技能目录（.biu/skill/<id>/）里已落盘的文件，相对路径、每行一个、已排序。由磁盘实时算出，不是存储字段。',
        },
      },
    },
    list: async () => (skills.listAsync ? await skills.listAsync() : skills.list()).map((item) => asRecord(item, false)),
    get: async (id) => {
      const skill = skills.recordOrNullAsync ? await skills.recordOrNullAsync(id) : skills.recordOrNull(id)
      if (!skill) return null
      const files = skills.filesOfAsync ? await skills.filesOfAsync(skill.id) : skills.filesOf(skill.id)
      return asRecord(skill, true, files)
    },
    create: async (rows) => {
      const out: DbRecord[] = []
      for (const fields of rows) {
        const pack = asCreateFiles(fields.files)
        const created = pack?.length
          ? await (skills.importAsync
              ? skills.importAsync({
                  id: String(fields.id ?? '').trim() || undefined,
                  name: String(fields.title ?? fields.name ?? ''),
                  description: String(fields.description ?? ''),
                  source: String(fields.source ?? ''),
                  tags: fields.tags,
                  emoji: fields.emoji,
                  enabled: fields.enabled as boolean | undefined,
                  files: pack,
                  // 不传 draft：由 store 按“记录字段 + SKILL.md frontmatter”综合判定。
                })
              : skills.import({
                  id: String(fields.id ?? '').trim() || undefined,
                  name: String(fields.title ?? fields.name ?? ''),
                  description: String(fields.description ?? ''),
                  source: String(fields.source ?? ''),
                  tags: fields.tags,
                  emoji: fields.emoji,
                  enabled: fields.enabled as boolean | undefined,
                  files: pack,
                }))
          : await (skills.createAsync
              ? skills.createAsync({
                  id: String(fields.id ?? '').trim() || undefined,
                  name: String(fields.title ?? fields.name ?? ''),
                  description: String(fields.description ?? ''),
                  source: String(fields.source ?? ''),
                  tags: fields.tags,
                  emoji: fields.emoji,
                  enabled: fields.enabled as boolean | undefined,
                  notes: String(fields.notes ?? fields.body ?? ''),
                  draft: !String(fields.description ?? '').trim(),
                })
              : skills.create({
                  id: String(fields.id ?? '').trim() || undefined,
                  name: String(fields.title ?? fields.name ?? ''),
                  description: String(fields.description ?? ''),
                  source: String(fields.source ?? ''),
                  tags: fields.tags,
                  emoji: fields.emoji,
                  enabled: fields.enabled as boolean | undefined,
                  notes: String(fields.notes ?? fields.body ?? ''),
                  draft: !String(fields.description ?? '').trim(),
                }))
        const files = skills.filesOfAsync ? await skills.filesOfAsync(created.id) : skills.filesOf(created.id)
        out.push(asRecord(created, true, files))
      }
      return out
    },
    update: async (id, patch, options) => {
      const payload = {
        ...(patch.title !== undefined ? { name: patch.title } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.source !== undefined ? { source: patch.source } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.emoji !== undefined ? { emoji: patch.emoji } : {}),
      }
      if (isBuiltinSkill(id)) {
        if (skills.patchAsync) await skills.patchAsync(id, payload, options)
        throw createBuiltinReadOnlyError(id, 'update')
      }
      const next = skills.patchAsync
        ? await skills.patchAsync(id, payload, options)
        : skills.patch(id, payload, options)
      const files = skills.filesOfAsync ? await skills.filesOfAsync(next.id) : skills.filesOf(next.id)
      return asRecord(next, true, files)
    },
    remove: async (query) => {
      const ids = query.ids ?? []
      for (const id of ids) {
        if (isBuiltinSkill(id)) throw createBuiltinReadOnlyError(id, 'delete')
      }
      for (const id of ids) {
        if (skills.removeAsync) await skills.removeAsync(id)
        else skills.remove(id)
      }
      return ids
    },
    actions: [
      {
        id: 'enable',
        label: '启用',
        when: { enabled: false, builtin: false },
        requiredAction: 'resource:read',
        run: (id) => {
          if (isBuiltinSkill(id)) throw createBuiltinReadOnlyError(id, 'update')
          return skills.setEnabledAsync ? skills.setEnabledAsync(id, true) : skills.setEnabled(id, true)
        },
      },
      {
        id: 'disable',
        label: '停用',
        when: { enabled: true, builtin: false },
        requiredAction: 'resource:read',
        run: (id) => {
          if (isBuiltinSkill(id)) throw createBuiltinReadOnlyError(id, 'update')
          return skills.setEnabledAsync ? skills.setEnabledAsync(id, false) : skills.setEnabled(id, false)
        },
      },
      {
        id: 'delete',
        label: '删除',
        for: 'both',
        placement: ['row', 'detail'],
        when: { builtin: false },
        tone: 'danger',
        requiredAction: 'resource:delete',
        description: '软删除：把这条技能放进回收站，列表不再显示。恢复走 /trash。',
      },
    ],
  }
}

function asCreateFiles(value: unknown): SkillImportFile[] | undefined {
  if (value == null || value === '') return undefined
  if (!Array.isArray(value)) throw new Error('files must be an array')
  return value.map((item) => {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
    return {
      path: String(rec.path ?? ''),
      content: rec.content == null ? undefined : String(rec.content),
      from: rec.from == null ? undefined : String(rec.from),
    }
  })
}
