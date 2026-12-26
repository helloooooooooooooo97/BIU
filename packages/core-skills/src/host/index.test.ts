import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, Service } from 'cordis'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { deleteEditorContentAsync, readEditorDocRecordAsync, writeEditorContentAsync } from '@biu/host-storage/editor-content'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import type { CollectionSpec, Database } from '@biu/type-file-system'
import * as skills from './index.ts'
import { packSkillImportAsync, parseFrontmatter, SkillsStore } from './store.ts'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'biu-skills-'))
  process.env.BIU_SKILL_ROOT = join(dir, 'skill')
  process.env.BIU_SKILLS_DIR = join(dir, 'legacy-skills')
})

afterEach(() => {
  delete process.env.BIU_SKILL_ROOT
  delete process.env.BIU_SKILLS_DIR
  rmSync(dir, { recursive: true, force: true })
})

class FakeDatabase extends Service implements Database {
  specs: CollectionSpec[] = []

  constructor(ctx: Context) {
    super(ctx, 'database')
  }

  register(spec: CollectionSpec) {
    this.specs.push(spec)
    return { dispose() {} }
  }

  async create() { return { kind: 'created', path: '', items: [] } }
  async writeContent() { return null }
  async content() { return null }
  async list() { return { items: [] } }
  async read() { return null }
  async update() { return null }
  async remove() { return null }
  async restore() { return null }
  async action() { return null }
  async stat() { return null }
}

class FakeHttp extends Service {
  routes = new Map<string, (route: unknown) => unknown>()

  constructor(ctx: Context) {
    super(ctx, 'http')
  }

  route(method: string, path: string, handler: (route: unknown) => unknown) {
    this.routes.set(`${method} ${path}`, handler)
  }
}

async function boot() {
  const ctx = new Context()
  const database = new FakeDatabase(ctx)
  const http = new FakeHttp(ctx)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  await ctx.plugin(skills)
  return { ctx, database, http }
}

const fixture = {
  files: [
    {
      path: 'abc/skill.md',
      content: '---\nname: ABC\ndescription: 需要执行 ABC 流程时使用\n---\n\n先阅读能力一。',
    },
    { path: 'abc/cap/cap1.md', content: '能力一' },
  ],
}

test('frontmatter keeps discovery metadata separate from body', () => {
  const parsed = parseFrontmatter(fixture.files[0]!.content)
  assert.equal(parsed.meta.name, 'ABC')
  assert.equal(parsed.meta.description, '需要执行 ABC 流程时使用')
  assert.equal(parsed.body, '先阅读能力一。')
})

test('prompt tells agents how to store scripts and source even before any skill exists', async () => {
  const { ctx } = await boot()
  const prompt = ctx.systemPrompt.assemble()
  assert.match(prompt, /\.biu\/skill\//)
  assert.match(prompt, /source/)
  assert.match(prompt, /db_create \/skills/)
  assert.match(prompt, /from/)
})

test('import keeps source url for attribution', async () => {
  const store = new SkillsStore()
  const record = await store.importAsync({
    source: 'https://github.com/tommyjepsen/awesome-ux-skills/blob/main/skills/craft/SKILL.md',
    files: [
      {
        path: 'design-craft/SKILL.md',
        content: '---\nname: Design Craft\ndescription: 治 AI 味时使用\n---\n\n十二条。',
      },
      { path: 'design-craft/scripts/capture.mjs', content: 'export const capture = 1' },
    ],
  })
  assert.equal(record.source, 'https://github.com/tommyjepsen/awesome-ux-skills/blob/main/skills/craft/SKILL.md')
  assert.match(readFileSync(join(process.env.BIU_SKILL_ROOT!, 'design-craft.md'), 'utf8'), /github.com\/tommyjepsen/)
  assert.deepEqual(await store.listFilesAsync(record.id), ['scripts/capture.mjs'])
})

test('directory import keeps SKILL.md as notes and other files on disk', async () => {
  const packed = await packSkillImportAsync(fixture.files)
  assert.equal(packed.notes, '先阅读能力一。')
  assert.equal(packed.files.length, 1)
  assert.equal(packed.files[0]?.path, 'cap/cap1.md')
})

test('store writes markdown under its own directory, not /pages', () => {
  const store = new SkillsStore()
  const record = store.create({ name: 'ABC', description: '需要时用', notes: '具体技能正文' })
  assert.equal(record.id, 'abc')
  assert.equal(store.get('abc')?.notes, '具体技能正文')
  assert.match(readFileSync(join(process.env.BIU_SKILL_ROOT!, 'abc.md'), 'utf8'), /具体技能正文/)
})

test('each conversation sees summaries while skill_read loads the body on demand', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  await spec.create!([{ title: 'ABC', description: '需要执行 ABC 流程时使用', files: fixture.files }])
  const prompt = ctx.systemPrompt.assemble()

  assert.match(prompt, /abc（ABC）：需要执行 ABC 流程时使用/)
  assert.doesNotMatch(prompt, /先阅读/)
  const read = await ctx.tools.invoke('skill_read', { id: 'abc' }) as { body: string }
  assert.match(read.body, /先阅读能力一/)
  const listed = await ctx.skills.filesOfAsync('abc')
  assert.deepEqual(listed, ['cap/cap1.md'])
})

test('/skills rows are Skill records, not Page pointers', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  await spec.create!([{ title: 'ABC', description: '需要执行 ABC 流程时使用', files: fixture.files }])
  const rows = await spec.list()
  const userRows = rows.filter((row) => row.id !== 'biu-orchestrate')

  assert.equal(userRows.length, 1)
  assert.equal(userRows[0]?.title, 'ABC')
  assert.equal(userRows[0]?.enabled, true)
  assert.equal(userRows[0]?.rootPageId, undefined)
  assert.ok(rows.some((row) => row.id === 'biu-orchestrate' && row.builtin === false))
  assert.equal(spec.schema.fields.source?.type, 'url')
  assert.equal(spec.schema.fields.files?.type, 'file')
  assert.equal(spec.schema.fields.fileList?.writable, false)
  assert.equal(spec.actions?.map((item) => item.id).join(','), 'enable,disable,delete')
})

test('import enables the skill when only the frontmatter carries a description', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  // 没有 records 字段 description，说明只在 SKILL.md frontmatter 里。
  await spec.create!([{ files: fixture.files }])
  const row = await spec.get!('abc')

  assert.equal(row?.description, '需要执行 ABC 流程时使用')
  assert.equal(row?.enabled, true)
})

test('import stays a disabled draft when nothing carries a description', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  await spec.create!([{ files: [{ path: 'SKILL.md', content: '# 没有 frontmatter 说明' }] }])
  const rows = await spec.list()
  const imported = rows.find((row) => row.id !== 'biu-orchestrate')

  assert.equal(imported?.enabled, false)
})

test('fileList is a read-only field derived from disk', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  await spec.create!([{ title: 'ABC', description: '需要执行 ABC 流程时使用', files: fixture.files }])

  const rows = await spec.list()
  assert.equal(rows.find((row) => row.id === 'abc')?.fileList, '')

  const detail = await spec.get!('abc')
  assert.equal(detail?.fileList, 'cap/cap1.md')

  // 落盘一个新脚本后，派生字段立刻反映出来（无需重写记录）。
  const store = new SkillsStore()
  const filesDir = await store.filesDirAsync('abc')
  const target = join(filesDir, 'scripts', 'run.mjs')
  mkdirSync(join(filesDir, 'scripts'), { recursive: true })
  writeFileSync(target, 'export {}\n')
  assert.equal((await spec.get!('abc'))?.fileList, 'cap/cap1.md\nscripts/run.mjs')
})

test('browser directory import creates an independent Skill record', async () => {
  const { http } = await boot()
  const handler = http.routes.get('POST /api/skills/import')
  assert.ok(handler)

  const replies: Array<{ code: number; body: unknown }> = []
  await handler!({
    json: async () => fixture,
    send: (code: number, body: unknown) => replies.push({ code, body }),
  })

  assert.deepEqual(replies, [{ code: 201, body: { ok: true, id: 'abc' } }])
  assert.equal(new SkillsStore().get('abc')?.notes, '先阅读能力一。')
  assert.equal(readFileSync(join(process.env.BIU_SKILL_ROOT!, 'abc/cap/cap1.md'), 'utf8'), '能力一')
})

test('skill files are downloadable over the read-only file route', async () => {
  const { ctx, http } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  await spec.create!([{ title: 'ABC', description: '需要执行 ABC 流程时使用', files: fixture.files }])

  const handler = http.routes.get('GET /api/skills/file')
  assert.ok(handler)

  const chunks: string[] = []
  const route = {
    query: new URLSearchParams('id=abc&path=cap%2Fcap1.md'),
    res: {
      writeHead: () => {},
      end: (body: string) => chunks.push(body),
    },
    send: (code: number, body: unknown) => chunks.push(`${code}:${JSON.stringify(body)}`),
  }
  await handler!(route)

  assert.equal(chunks.join(''), '能力一')

  // 越界路径必须被拒。
  const blocked: string[] = []
  await handler!({
    query: new URLSearchParams('id=abc&path=..%2Fabc.md'),
    res: { writeHead: () => {}, end: (b: string) => blocked.push(b) },
    send: (_c: number, b: unknown) => blocked.push(JSON.stringify(b)),
  })
  assert.match(blocked.join(''), /invalid skill file path/)
})

test('/skills new button creates a disabled draft before description is filled', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  const rows = await spec.create!([{ title: '新技能' }])

  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.title, '新技能')
  assert.equal(rows[0]?.id, 'new-skill')
  assert.equal(rows[0]?.description, '')
  assert.equal(rows[0]?.enabled, false)
  assert.equal(ctx.systemPrompt.assemble().includes('新技能'), false)

  const again = await spec.create!([{}])
  assert.equal(again[0]?.id, 'new-skill')
  assert.equal(new SkillsStore().list().filter((item) => item.name === '新技能').length, 1)
})

test('skills list rereads after writes and does not open sqlite per row', async () => {
  const src = readFileSync(resolve(import.meta.dirname, './store.ts'), 'utf8')
  const listFn = src.match(/list\(\): SkillRecord\[] \{[\s\S]*?\n  get\(/)?.[0] ?? ''
  assert.match(listFn, /readFileRecord/)
  assert.doesNotMatch(listFn, /openAndMigrateBiu/)
  assert.doesNotMatch(listFn, /this\.get\(/)

  const store = new SkillsStore()
  store.create({ name: 'Alpha', description: 'one' })
  assert.equal(store.list().length, 1)
  store.create({ name: 'Beta', description: 'two' })
  assert.deepEqual(store.list().map((item) => item.id).sort(), ['alpha', 'beta'])
  await store.removeAsync('alpha')
  assert.deepEqual(store.list().map((item) => item.id), ['beta'])
})

test('blank create reuses one draft instead of timestamp ids', () => {
  const store = new SkillsStore()
  const first = store.create({})
  const second = store.create({ name: '新技能' })
  assert.equal(first.id, 'new-skill')
  assert.equal(second.id, first.id)
  assert.equal(store.list().length, 1)
})

test('legacy empty placeholder directories are not imported on boot', async () => {
  const empty = join(process.env.BIU_SKILLS_DIR!, '空技能')
  mkdirSync(empty, { recursive: true })
  writeFileSync(join(empty, 'SKILL.md'), '---\nname: 新技能\ndescription: ""\n---\n\n')

  const { ctx } = await boot()
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(new SkillsStore().list().filter((s) => s.id !== 'biu-orchestrate').length, 0)
  assert.equal(await ctx.skills.migrateLegacyDirectories(), 0)
  assert.equal(new SkillsStore().list().filter((s) => s.id !== 'biu-orchestrate').length, 0)
})

test('startup migrates legacy .biu/skills directories once', async () => {
  const legacy = join(process.env.BIU_SKILLS_DIR!, 'abc')
  mkdirSync(join(legacy, 'cap'), { recursive: true })
  writeFileSync(
    join(legacy, 'SKILL.md'),
    '---\nname: ABC\ndescription: 旧目录技能\n---\n\n读取能力。',
  )
  writeFileSync(join(legacy, 'cap/one.md'), '能力正文')

  const first = await boot()
  const deadline = Date.now() + 2000
  let record = new SkillsStore().get('abc')
  while (!record && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    record = new SkillsStore().get('abc')
  }
  assert.ok(record)
  assert.match(record.notes, /读取能力/)
  assert.doesNotMatch(record.notes, /能力正文/)
  const store = new SkillsStore()
  assert.deepEqual(await store.listFilesAsync('abc'), ['cap/one.md'])
  assert.match((await store.readFileAsync('abc', 'cap/one.md')).text, /能力正文/)

  assert.equal(await first.ctx.skills.migrateLegacyDirectories(), 0)
})

test('legacy skill directories are migrated, and skill HTTP routes are exposed', async () => {
  const { ctx, http } = await boot()
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.deepEqual([...http.routes.keys()], ['POST /api/skills/import', 'GET /api/skills/file'])

  const legacy = join(process.env.BIU_SKILLS_DIR!, 'late-skill')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(
    join(legacy, 'SKILL.md'),
    '---\nname: Late Skill\ndescription: 运行期间新增\n---\n\n新增正文',
  )

  assert.equal(await ctx.skills.migrateLegacyDirectories(), 1)
  assert.equal(new SkillsStore().get('late-skill')?.name, 'Late Skill')
})

test('import writes extra files under the skill id directory', async () => {
  const store = new SkillsStore()
  const record = await store.importAsync({
    files: [
      {
        path: 'pretty-mermaid/SKILL.md',
        content: '---\nname: Pretty Mermaid\ndescription: 画 Mermaid 图时使用\n---\n\n先读脚本。',
      },
      { path: 'pretty-mermaid/scripts/render.mjs', content: 'export const render = () => {}' },
      { path: 'pretty-mermaid/package.json', content: '{"name":"pretty-mermaid"}' },
    ],
  })
  assert.equal(record.id, 'pretty-mermaid')
  assert.equal(record.notes, '先读脚本。')
  assert.deepEqual(await store.listFilesAsync(record.id), ['package.json', 'scripts/render.mjs'])
  assert.match((await store.readFileAsync(record.id, 'scripts/render.mjs')).text, /export const render/)
})

test('skills exposes enable/disable/delete; files are read and written through the workspace path', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  await spec.create!([{ title: 'Pretty', description: '画图时用', notes: '正文' }])
  assert.deepEqual(spec.actions?.map((item) => item.id), ['enable', 'disable', 'delete'])

  // 与 agent 用 bash 写文件等价：直接落到 .biu/skill/<id>/ 下。
  const store = new SkillsStore()
  const scripts = join(await store.filesDirAsync('pretty'), 'scripts')
  mkdirSync(scripts, { recursive: true })
  writeFileSync(join(scripts, 'copied.mjs'), 'export const fromDisk = 1\n')

  assert.deepEqual(await ctx.skills.filesOfAsync('pretty'), ['scripts/copied.mjs'])
  assert.equal((await store.readFileAsync('pretty', 'scripts/copied.mjs')).text, 'export const fromDisk = 1\n')
  assert.equal((await spec.get!('pretty'))?.fileList, 'scripts/copied.mjs')
})

test('remove deletes the skill markdown and its files directory', async () => {
  const store = new SkillsStore()
  const record = await store.importAsync({
    files: [
      { path: 'gone/SKILL.md', content: '---\nname: Gone\ndescription: 删掉时用\n---\n\n正文' },
      { path: 'gone/scripts/a.mjs', content: '1' },
    ],
  })
  const dir = await store.filesDirAsync(record.id)
  assert.equal(await store.removeAsync(record.id), true)
  assert.equal(await store.getAsync(record.id), null)
  assert.equal(existsSync(dir), false)
})

test('db_create /skills copies a pack from disk via files[].from', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  const src = join(dir, 'render.mjs')
  writeFileSync(src, 'export const render = () => {}\n')
  await spec.create!([{
    title: 'Pretty Mermaid',
    description: '画图时用',
    source: 'https://github.com/example/pretty-mermaid',
    files: [
      { path: 'SKILL.md', content: '---\nname: Pretty Mermaid\ndescription: 画图时用\n---\n\n先读脚本。' },
      { path: 'scripts/render.mjs', from: src },
    ],
  }])
  const store = new SkillsStore()
  assert.equal((await store.getAsync('pretty-mermaid'))?.source, 'https://github.com/example/pretty-mermaid')
  assert.equal((await store.readFileAsync('pretty-mermaid', 'scripts/render.mjs')).text, 'export const render = () => {}\n')
})

test('db_update can set skill tags and persist them', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  await spec.create!([{ title: 'ABC', description: '说明', notes: '正文' }])
  const updated = await spec.update!('abc', { tags: ['design', 'ux'] })
  assert.deepEqual(updated.tags, ['design', 'ux'])
  assert.deepEqual(new SkillsStore().get('abc')?.tags, ['design', 'ux'])
  const again = await spec.update!('abc', { tags: [] })
  assert.deepEqual(again.tags, [])
  assert.deepEqual(new SkillsStore().get('abc')?.tags, [])
})

test('db_content can update Skill notes without touching pages', async () => {
  const { ctx } = await boot()
  const spec = (ctx.database as FakeDatabase).specs.find((item) => item.path === '/skills')!
  await spec.create!([{ title: 'ABC', description: '说明', notes: '旧正文' }])
  const updated = await spec.update!('abc', { notes: '新正文' })
  assert.equal(updated.notes, '新正文')
  assert.equal(new SkillsStore().get('abc')?.notes, '新正文')
})

test('SkillsStore updates cached list in place on put/remove and deduplicates concurrent listAsync', async () => {
  const store = new SkillsStore()
  // Warm cache asynchronously
  const [a, b] = await Promise.all([store.listAsync(), store.listAsync()])
  assert.equal(a, b)
  assert.equal(a.length, 0)

  // Mutations update the cached list in-place so subsequent list() calls stay warm
  await store.createAsync({ name: 'Zeta', description: 'z desc', notes: 'z body' })
  await store.createAsync({ name: 'Alpha', description: 'a desc', notes: 'a body' })
  assert.deepEqual(store.list().map((item) => item.id), ['alpha', 'zeta'])

  await store.patchAsync('zeta', { description: 'z updated' })
  assert.equal(store.list().find((item) => item.id === 'zeta')?.description, 'z updated')

  await store.removeAsync('alpha')
  assert.deepEqual(store.list().map((item) => item.id), ['zeta'])
})

test('skills prompt section localizes cleanly for en-US vs zh-CN', async () => {
  const { ctx } = await boot()
  const emptyEn = ctx.systemPrompt.assemble(undefined, { locale: 'en-US' })
  assert.match(emptyEn, /Install skills from GitHub: use db_create \/skills/)
  assert.match(emptyEn, /biu-orchestrate/)
  assert.doesNotMatch(emptyEn, /[\u4e00-\u9fff]/)

  ctx.skills.create({
    name: 'Release Audit',
    description: 'Check release checklist',
    source: 'https://example.com/skills/release.md',
    notes: 'Verify changelog and tags.',
  })
  const withSkillEn = ctx.systemPrompt.assemble(undefined, { locale: 'en-US' })
  assert.match(withSkillEn, /These skills are stored in \/skills; only summaries are listed here/)
  assert.match(withSkillEn, /- release-audit \(Release Audit\): Check release checklist \(source: https:\/\/example\.com\/skills\/release\.md\)/)
  assert.doesNotMatch(withSkillEn, /[\u4e00-\u9fff]/)

  const withSkillZh = ctx.systemPrompt.assemble(undefined, { locale: 'zh-CN' })
  assert.match(withSkillZh, /从 GitHub 安装技能/)
  assert.match(withSkillZh, /来源 https:\/\/example\.com\/skills\/release\.md/)
})

test('readFileBytesAsync and GET /api/skills/file preserve binary bytes and block symlink escapes', async () => {
  const { ctx, http } = await boot()
  const store = new SkillsStore()
  await store.createAsync({ id: 'bin-skill', name: 'Binary', description: 'binary assets' })
  const filesDir = await store.filesDirAsync('bin-skill')
  mkdirSync(filesDir, { recursive: true })
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80])
  writeFileSync(join(filesDir, 'icon.png'), pngBytes)

  const outsideSecret = join(dir, 'outside-secret.txt')
  writeFileSync(outsideSecret, 'SECRET_DATA')
  symlinkSync(outsideSecret, join(filesDir, 'leak.txt'))

  // Binary bytes preserved exactly without UTF-8 corruption
  const readRes = await store.readFileBytesAsync('bin-skill', 'icon.png')
  assert.equal(readRes.bytes.equals(pngBytes), true)

  // Symlink escaping filesDir rejected in async reads
  await assert.rejects(() => store.readFileBytesAsync('bin-skill', 'leak.txt'), /unknown skill file/)
  await assert.rejects(() => store.readFileAsync('bin-skill', 'leak.txt'), /unknown skill file/)

  // HTTP route serves raw Buffer bytes
  const handler = http.routes.get('GET /api/skills/file')!
  let status = 0
  let ended: unknown = null
  const headers: Record<string, string> = {}
  await handler({
    query: new URLSearchParams({ id: 'bin-skill', path: 'icon.png' }),
    res: {
      writeHead(code: number, h: Record<string, string>) {
        status = code
        Object.assign(headers, h)
      },
      end(body: unknown) {
        ended = body
      },
    },
    send(code: number, body: unknown) {
      status = code
      ended = body
    },
  } as never)
  assert.equal(status, 200)
  assert.equal(headers['content-type'], 'image/png')
  assert.ok(Buffer.isBuffer(ended))
  assert.equal((ended as Buffer).equals(pngBytes), true)
  assert.ok(ctx.skills)
})

test('SkillsStore uses /skills editor_content key, honors empty notes, falls back to legacy /skills/<ws>, and cleans up on remove', async () => {
  const prevHome = process.env.BIU_HOME
  process.env.BIU_HOME = dir
  const driver = new SqliteAsyncDriver({ path: biuSqlitePath(dir) })
  try {
    const store = new SkillsStore(join(dir, 'ws-skills'), 'ws-alpha', { sql: driver })
    await store.createAsync({ id: 'doc-skill', name: 'Doc', description: 'desc', notes: 'initial body' })
    // Verify canonical /skills collection key is used (not /skills/ws-alpha)
    {
      const rec = await readEditorDocRecordAsync(driver.forWorkspace('ws-alpha'), '/skills', 'doc-skill')
      assert.equal(rec.body, 'initial body')
      assert.ok(rec.version >= 1)
    }

    // Intentionally emptying notes must NOT fall back to stale markdown file content
    writeFileSync(
      join(dir, 'ws-skills', 'doc-skill.md'),
      '---\nname: "Doc"\ndescription: "desc"\nsource: ""\ntags: []\nemoji: ""\nenabled: true\ncreatedAt: 1\nupdatedAt: 1\n---\n\nstale disk text\n',
    )
    await store.patchAsync('doc-skill', { notes: '' })
    // Re-write disk file with stale text to prove editor_content empty row wins
    writeFileSync(
      join(dir, 'ws-skills', 'doc-skill.md'),
      '---\nname: "Doc"\ndescription: "desc"\nsource: ""\ntags: []\nemoji: ""\nenabled: true\ncreatedAt: 1\nupdatedAt: 1\n---\n\nstale disk text\n',
    )
    const afterEmpty = await store.getAsync('doc-skill')
    assert.equal(afterEmpty?.notes, '')

    // Removing skill deletes its editor_content row
    await store.removeAsync('doc-skill')
    {
      const rec = await readEditorDocRecordAsync(driver.forWorkspace('ws-alpha'), '/skills', 'doc-skill')
      assert.equal(rec.version, 0)
      assert.equal(rec.body, '')
    }

    // Legacy /skills/<wsId> fallback works when /skills row is absent
    await store.createAsync({ id: 'legacy-ws', name: 'Legacy', description: 'desc', notes: 'disk' })
    await deleteEditorContentAsync(driver.forWorkspace('ws-alpha'), '/skills', 'legacy-ws')
    await writeEditorContentAsync(driver.forWorkspace('ws-alpha'), '/skills/ws-alpha', 'legacy-ws', 'from legacy ws key')
    const hydrated = await store.getAsync('legacy-ws')
    assert.equal(hydrated?.notes, 'from legacy ws key')
  } finally {
    await driver.close()
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
  }
})

test('SkillsStore uses isDistributed capability flag instead of driver string check (LocalFsBlobDriver stays local in desktop mode)', async () => {
  const { Context } = await import('cordis')
  const { LocalFsBlobDriver } = await import('../../../host-drivers-local/src/host/blob-fs.ts')
  const prevOnline = process.env.BIU_ONLINE
  const dir = mkdtempSync(join(tmpdir(), 'skills-blob-cap-'))
  const ctx = new Context()
  try {
    delete process.env.BIU_ONLINE
    const localBlob = new LocalFsBlobDriver(ctx, { rootDir: dir })
    const desktopStore = new SkillsStore(join(dir, 'skills'), 'ws-1', { blob: localBlob })
    assert.equal(localBlob.driver, 'local-fs')
    assert.equal(localBlob.isDistributed, false)
    assert.equal(desktopStore.isBlobBacked(), false, 'LocalFsBlobDriver must NOT trigger cloud blob mode in desktop')

    const distBlob = Object.create(localBlob, {
      isDistributed: { value: true, enumerable: true },
    }) as import('@biu/host-runtime/ports').BlobStorePort
    const distStore = new SkillsStore(join(dir, 'skills'), 'ws-1', { blob: distBlob })
    assert.equal(distStore.isBlobBacked(), true, 'distributed BlobStorePort must enable blob-backed skill storage')

    process.env.BIU_ONLINE = '1'
    assert.equal(desktopStore.isBlobBacked(), true, 'cloud hostMode must enable blob-backed skill storage')
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SkillsStore async file operations reject unknown skills and sync create rejects files[]', async () => {
  const store = new SkillsStore()
  await assert.rejects(
    () => store.replaceFilesAsync('missing-skill', [{ path: 'a.txt', content: 'hi' }]),
    /unknown skill: missing-skill/,
  )
  assert.throws(
    () =>
      store.create({
        id: 'sync-with-files',
        name: 'Sync Files',
        description: 'not allowed synchronously',
        files: [{ path: 'a.txt', content: 'hi' }],
      }),
    /use createAsync or importAsync/,
  )
  await store.createAsync({ id: 'replace-ok', name: 'Replace Ok', description: 'ok' })
  const listed = await store.replaceFilesAsync('replace-ok', [
    { path: 'scripts/a.mjs', content: 'export const a = 1\n' },
    { path: 'README.md', content: 'hello' },
  ])
  assert.deepEqual(listed, ['README.md', 'scripts/a.mjs'])
  assert.equal((await store.readFileAsync('replace-ok', 'scripts/a.mjs')).text, 'export const a = 1\n')
})
