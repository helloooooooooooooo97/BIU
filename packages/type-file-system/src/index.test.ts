import { test } from 'vitest'
import assert from 'node:assert/strict'
import { allocateRecordId, asImageSrc, asImageSrcList, asAttachment, asAttachmentList, asPerson, asPersonList, appendPerson, personKey, actionVisibleToUser, BUILTIN_FIELDS, emptySchemaValue, isAllocatedRecordId, isAssignableRecordId, isEmptySchemaValue, hasCollectionDeleteQuery, isReservedSchemaFieldKey, isReservedSchemaFieldLabel, isSchemaFieldKey, matchSchemaField, normalizeSchemaPack, normalizeSchemaValue, parseAtomicFields, pruneSchemaValue, recordBuiltinValues, REQUIRED_RECORD_FIELD_KEYS, REQUIRED_RECORD_FIELDS, resolveSchemaFieldKey, retagSchemaValue, sanitizeRecordPatch, sanitizeTagValuesPatch, schemaSearchHaystack, TAG_PROPERTY_TYPES, withBuiltinFields, type CollectionSchema, type CollectionSchemaPack } from './index.ts'

test('asImageSrc keeps http, data:image, and same-origin image paths', () => {
  assert.equal(asImageSrc('https://example.com/a.png'), 'https://example.com/a.png')
  assert.equal(asImageSrc('data:image/svg+xml;base64,QQ=='), 'data:image/svg+xml;base64,QQ==')
  assert.equal(asImageSrc('/page-covers/red.png'), '/page-covers/red.png')
  assert.equal(asImageSrc('/covers/photo.webp?v=1'), '/covers/photo.webp?v=1')
  assert.equal(asImageSrc({ src: '/page-covers/blue.png' }), '/page-covers/blue.png')
})

test('asImageSrcList keeps multiple images and asImageSrc takes the first', () => {
  assert.deepEqual(asImageSrcList(['/page-covers/red.png', 'https://example.com/a.png']), [
    '/page-covers/red.png',
    'https://example.com/a.png',
  ])
  assert.equal(asImageSrc(['/page-covers/red.png', 'https://example.com/a.png']), '/page-covers/red.png')
  assert.deepEqual(asImageSrcList('/page-covers/blue.png'), ['/page-covers/blue.png'])
  assert.deepEqual(asImageSrcList(['javascript:alert(1)', '/page-covers/red.png']), ['/page-covers/red.png'])
  assert.deepEqual(
    asImageSrcList(JSON.stringify(['/page-covers/red.png', '/page-covers/blue.png'])),
    ['/page-covers/red.png', '/page-covers/blue.png'],
  )
})

test('asAttachmentList keeps multiple files and asAttachment takes the first', () => {
  const a = { name: 'a.pdf', href: 'https://cdn.example/a.pdf' }
  const b = { name: 'b.pdf', href: '/api/page/file/b.pdf' }
  assert.deepEqual(asAttachmentList([a, b]), [a, b])
  assert.equal(asAttachment([a, b])?.href, a.href)
  assert.deepEqual(asAttachmentList(''), [])
  assert.deepEqual(asAttachmentList({ name: '', href: '' }), [])
  assert.equal(asAttachment({ name: 'pack.zip', href: 'assets/pack.zip' })?.href, 'assets/pack.zip')
  assert.deepEqual(
    asAttachmentList([
      { name: 'a.bin', href: 'assets/a.bin' },
      { name: 'b.bin', href: '/api/page/file/b.bin' },
    ]).map((file) => file.name),
    ['a.bin', 'b.bin'],
  )
})

test('asImageSrc rejects scripts and non-image paths', () => {
  assert.equal(asImageSrc('javascript:alert(1)'), '')
  assert.equal(asImageSrc('//evil.example/x.png'), '')
  assert.equal(asImageSrc('/not-an-image.txt'), '')
  assert.equal(asImageSrc('../secret.png'), '')
})

test('schemaSearchHaystack includes tag labels and field values', () => {
  const text = schemaSearchHaystack(
    { tags: ['dp'], values: { dp: { complexity: 'O(n)' } } },
    [{ id: 'dp', label: '动态规划', fields: [] }],
  )
  assert.match(text, /动态规划/)
  assert.match(text, /O\(n\)/)
})

test('retagSchemaValue does not revive bags for a collection that was removed then attached again', () => {
  const leftover = { tags: ['dp'], values: { dp: { complexity: 'O(n)' } } }
  const cleared = retagSchemaValue(leftover, [])
  assert.deepEqual(cleared, { tags: [], values: {} })
  assert.deepEqual(retagSchemaValue(cleared, ['dp']), { tags: ['dp'], values: {} })
  assert.deepEqual(retagSchemaValue({ tags: [], values: leftover.values }, ['dp']), { tags: ['dp'], values: {} })
  assert.deepEqual(retagSchemaValue(leftover, ['dp']), leftover)
})

test('empty schema values are tags=[] and values={}', () => {
  assert.equal(isEmptySchemaValue(emptySchemaValue()), true)
  assert.equal(isEmptySchemaValue({ tags: [], values: { dp: {} } }), true)
  assert.equal(isEmptySchemaValue({ tags: ['dp'], values: {} }), false)
  assert.equal(isEmptySchemaValue({ tags: [], values: { dp: { complexity: 'O(n)' } } }), false)
})

test('reserved schema fields include 标签 / tag by key or label', () => {
  assert.equal(isReservedSchemaFieldKey('tag'), true)
  assert.equal(isReservedSchemaFieldKey('tag'), true)
  assert.equal(isReservedSchemaFieldKey('title'), true)
  assert.equal(isReservedSchemaFieldKey('tags'), true)
  assert.equal(isReservedSchemaFieldLabel('标签'), true)
  assert.equal(isReservedSchemaFieldLabel('类型'), false)
  assert.equal(isReservedSchemaFieldLabel('标题'), true)
  assert.equal(isReservedSchemaFieldLabel('tag'), true)
  assert.equal(isReservedSchemaFieldKey('parentId'), true)
  assert.equal(isReservedSchemaFieldKey('dependsOn'), true)
  assert.equal(isReservedSchemaFieldLabel('父级'), true)
  assert.equal(isReservedSchemaFieldLabel('依赖'), true)
  assert.equal(isReservedSchemaFieldKey('createdBy'), true)
  assert.equal(isReservedSchemaFieldKey('updatedBy'), true)
  assert.equal(isReservedSchemaFieldKey('views'), true)
  assert.equal(isReservedSchemaFieldKey('propViews'), true)
  assert.equal(isReservedSchemaFieldKey('layouts'), true)
  assert.equal(isReservedSchemaFieldLabel('创建人'), true)
  assert.equal(isReservedSchemaFieldLabel('编辑人'), true)
})

test('normalizeSchemaPack keeps nested tag fields and action', () => {
  const pack = normalizeSchemaPack({
    id: 'dp',
    label: '动态规划',
    fields: [
      { key: 'complexity', type: 'string' },
      { key: 'nested', type: 'tag' },
      { key: 'run', type: 'action' },
    ],
  })
  assert.equal(pack?.id, 'dp')
  assert.deepEqual(pack?.fields.map((field) => field.key), ['complexity', 'nested', 'run'])
  assert.equal(pack?.fields.find((field) => field.key === 'nested')?.type, 'tag')
  assert.equal(pack?.fields[0]?.label, 'complexity')
})

test('schema field keeps a stable key and a separate label', () => {
  assert.equal(isSchemaFieldKey('4829103'), true)
  const pack = normalizeSchemaPack({
    id: 'film',
    label: '影片',
    fields: [
      { key: '导演', type: 'string' },
      { key: '4829103', type: 'string', label: '复杂度' },
      { type: 'string', label: '年份' },
    ],
  })
  assert.deepEqual(
    pack?.fields.map((field) => ({ key: field.key, label: field.label })),
    [
      { key: '导演', label: '导演' },
      { key: '4829103', label: '复杂度' },
      { key: '年份', label: '年份' },
    ],
  )
  const parsed = parseAtomicFields([{ key: '4829103', type: 'string', label: '导演' }, { type: 'number', label: '票房' }])
  assert.equal(parsed[0]?.key, '4829103')
  assert.equal(parsed[0]?.label, '导演')
  assert.equal(parsed[1]?.label, '票房')
  assert.match(parsed[1]!.key, /^\d+$/)
  assert.notEqual(parsed[1]?.key, '票房')
  const reused = parseAtomicFields(
    [{ type: 'number', label: '票房' }],
    { existingFields: parsed },
  )
  assert.equal(reused[0]?.key, parsed[1]?.key)
  assert.equal(reused[0]?.label, '票房')
  assert.throws(
    () => parseAtomicFields([{ key: '1', type: 'string', label: '导演' }, { key: '2', type: 'number', label: '导演' }]),
    /duplicate field name/,
  )
})

test('normalizeSchemaPack keeps deleted fields and their labels', () => {
  const pack = normalizeSchemaPack({
    id: 'dp',
    label: '动态规划',
    fields: [{ key: '4829103', type: 'string', label: '复杂度', deleted: true }],
  })
  assert.equal(pack?.fields[0]?.key, '4829103')
  assert.equal(pack?.fields[0]?.label, '复杂度')
  assert.equal(pack?.fields[0]?.deleted, true)
})

test('normalizeSchemaPack drops reserved or duplicate field names', () => {
  const pack = normalizeSchemaPack({
    id: 'dp',
    label: '动态规划',
    fields: [
      { key: 'tag', type: 'string', label: '别的名字' },
      { key: 'extra', type: 'string', label: '标签' },
      { key: 'title', type: 'string', label: '题目' },
      { key: 'complexity', type: 'string', label: '复杂度' },
      { key: 'dup', type: 'string', label: '复杂度' },
    ],
  })
  assert.deepEqual(pack?.fields.map((field) => field.key), ['complexity'])
})

test('withBuiltinFields always includes writable tag and strips tags', () => {
  const fields = withBuiltinFields({
    title: { type: 'string', writable: true },
    parentId: { type: 'string', label: '父级', writable: true },
    tags: { type: 'multi-select', label: '标签', writable: true },
  })
  assert.equal(fields.tag?.type, 'tag')
  assert.equal(fields.tag?.writable, true)
  assert.equal(fields.tag?.label, '标签')
  assert.equal(fields.tags, undefined)
  assert.equal(fields.emoji?.writable, true)
  assert.equal(fields.parentId?.writable, true)
  assert.equal(fields.parentId?.label, '父级')
  assert.equal(fields.parentId?.type, 'ref')
  assert.equal(fields.dependsOn?.type, 'multi-ref')
  assert.equal(fields.dependsOn?.writable, true)
  assert.equal(fields.dependsOn?.label, '依赖')
  assert.equal(fields.createdBy?.type, 'person')
  assert.equal(fields.createdBy?.writable, false)
  assert.equal(fields.updatedBy?.type, 'person')
  assert.equal(fields.updatedBy?.writable, false)
  assert.equal(fields.updatedBy?.multiple, true)
  assert.equal(fields.views?.writable, true)
  assert.equal(fields.propViews?.writable, true)
  assert.equal(fields.layouts?.writable, true)
  assert.equal(fields.layouts?.label, '全局视图')
})

test('withBuiltinFields keeps 内容视图 even if a collection labels views as 视图', () => {
  const fields = withBuiltinFields({
    title: { type: 'string', writable: true },
    views: { type: 'string', label: '视图', writable: true },
  })
  assert.equal(fields.views?.label, '内容视图')
})

test('recordBuiltinValues fills required record columns', () => {
  assert.deepEqual(recordBuiltinValues({}), {
    createdAt: 0,
    updatedAt: 0,
    emoji: '',
    tag: { tags: [], values: {} },
    parentId: '',
    sortOrder: '',
    dependsOn: [],
    createdBy: null,
    updatedBy: null,
  })
  assert.equal(recordBuiltinValues({ createdAt: 10, emoji: '📄' }).emoji, '📄')
  assert.equal('tags' in recordBuiltinValues({ tags: ['a'] }), false)
  assert.equal(recordBuiltinValues({ parentId: 'p1' }).parentId, 'p1')
  assert.equal(recordBuiltinValues({ sortOrder: 'a0' }).sortOrder, 'a0')
  assert.deepEqual(recordBuiltinValues({ dependsOn: ['a', 'a', ''] }).dependsOn, ['a'])
})

test('required record fields are icon, timestamps, tag, parent, and dependency', () => {
  assert.deepEqual([...REQUIRED_RECORD_FIELD_KEYS].sort(), [
    'createdAt',
    'createdBy',
    'dependsOn',
    'emoji',
    'layouts',
    'parentId',
    'propViews',
    'sortOrder',
    'tag',
    'updatedAt',
    'updatedBy',
    'views',
  ])
  assert.equal(REQUIRED_RECORD_FIELDS.createdBy.type, 'person')
  assert.equal(REQUIRED_RECORD_FIELDS.updatedBy.type, 'person')
  assert.equal(REQUIRED_RECORD_FIELDS.updatedBy.multiple, true)
  assert.equal(REQUIRED_RECORD_FIELDS.emoji.type, 'string')
  assert.equal(REQUIRED_RECORD_FIELDS.tag.type, 'tag')
  assert.equal(REQUIRED_RECORD_FIELDS.createdAt.type, 'datetime')
  assert.equal(REQUIRED_RECORD_FIELDS.updatedAt.type, 'datetime')
  assert.equal(REQUIRED_RECORD_FIELDS.parentId.type, 'ref')
  assert.equal(REQUIRED_RECORD_FIELDS.dependsOn.type, 'multi-ref')
  assert.equal(BUILTIN_FIELDS.content.type, 'file')
  assert.equal((TAG_PROPERTY_TYPES as readonly string[]).includes('file'), false)
  assert.equal(TAG_PROPERTY_TYPES.includes('attachment'), true)
  assert.equal(TAG_PROPERTY_TYPES.includes('document'), true)
  assert.equal(TAG_PROPERTY_TYPES.includes('image'), true)
})

test('asPerson reads user, system, and agent session ids', () => {
  assert.deepEqual(asPerson('用户'), { kind: 'user', name: '用户' })
  assert.deepEqual(asPerson('系统'), { kind: 'system', name: '系统' })
  assert.equal(personKey(asPerson({ kind: 'agent', name: '指挥', sessionId: 's1' })), 's1')
  assert.equal(asPerson({ kind: 'agent', name: '蓝', sessionId: 's1', mascot: { shape: 'blob', color: 'cyan' } })?.mascot?.shape, 'blob')
  assert.equal(asPerson(''), null)
})

test('updatedBy is a person list that appends unique editors', () => {
  const user = { kind: 'user' as const, name: '用户' }
  const agent = { kind: 'agent' as const, name: '蓝', sessionId: 's1' }
  assert.deepEqual(asPersonList(user), [user])
  assert.deepEqual(appendPerson(user, agent), [user, agent])
  assert.equal(appendPerson([user, agent], agent).length, 2)
  const ada = { kind: 'user' as const, name: 'Ada', accountId: 'acc-ada' }
  const bob = { kind: 'user' as const, name: 'Bob', accountId: 'acc-bob' }
  assert.deepEqual(appendPerson(ada, bob), [ada, bob])
  assert.equal(personKey(asPerson(ada)), 'user:acc-ada')
})

test('hasCollectionDeleteQuery requires ids, q, or a non-empty filter', () => {
  assert.equal(hasCollectionDeleteQuery({}), false)
  assert.equal(hasCollectionDeleteQuery({ ids: [] }), false)
  assert.equal(hasCollectionDeleteQuery({ ids: ['a'] }), true)
  assert.equal(hasCollectionDeleteQuery({ q: '  x ' }), true)
  assert.equal(hasCollectionDeleteQuery({ filter: { status: 'open' } }), true)
  assert.equal(hasCollectionDeleteQuery({ filter: { status: '' } }), false)
})

test('actionVisibleToUser shows user and both, hides agent', () => {
  assert.equal(actionVisibleToUser({}), true)
  assert.equal(actionVisibleToUser({ for: 'both' }), true)
  assert.equal(actionVisibleToUser({ for: 'user' }), true)
  assert.equal(actionVisibleToUser({ for: 'agent' }), false)
})

test('sanitizeRecordPatch rejects unknown, read-only, computed, and bad types', () => {
  const schema: CollectionSchema = {
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string', writable: true, label: '标题' },
      score: { type: 'number', writable: true, label: '分数' },
      status: { type: 'string', writable: true, enum: ['open', 'done'], label: '状态' },
      spent: { type: 'number', writable: true, computed: true, label: '耗时' },
    },
  }
  assert.deepEqual(sanitizeRecordPatch(schema, { title: 'A', score: '3' }), { title: 'A', score: 3 })
  assert.throws(() => sanitizeRecordPatch(schema, { createdBy: { kind: 'user', name: '用户' } }), /field not writable: createdBy/)
  assert.throws(() => sanitizeRecordPatch(schema, { createdAt: 1 }), /field not writable: createdAt/)
  assert.throws(() => sanitizeRecordPatch(schema, { id: 'x' }), /field not writable: id/)
  assert.throws(() => sanitizeRecordPatch(schema, { spent: 1 }), /field not writable: spent/)
  assert.throws(() => sanitizeRecordPatch(schema, { missing: 1 }), /unknown field: missing/)
  assert.throws(() => sanitizeRecordPatch(schema, { score: 'nope' }), /expected number/)
  assert.throws(() => sanitizeRecordPatch(schema, { status: 'closed' }), /value not in enum/)
  assert.deepEqual(sanitizeRecordPatch(schema, { 标题: 'B', 分数: 4 }), { title: 'B', score: 4 })
})

test('pruneSchemaValue drops deleted tag property leftovers', () => {
  const packed = pruneSchemaValue(
    {
      tags: ['tag-13'],
      values: {
        'tag-13': {
          '183359745': '',
          '530659262': '',
          '2041995583': [{ name: '规划.md', href: '/api/db/file/doc.md' }],
        },
      },
    },
    [
      {
        id: 'tag-13',
        label: '附件 1',
        fields: [{ key: '2041995583', type: 'document', label: '文档', writable: true }],
      },
    ],
  )
  assert.deepEqual(Object.keys(packed.values['tag-13'] ?? {}).sort(), ['2041995583'])
})

test('matchSchemaField finds fields by id key or display label', () => {
  const fields = [
    { key: '530659262', type: 'document', label: '文档' },
    { key: 'title', type: 'string', label: '标题' },
  ]
  assert.equal(matchSchemaField(fields, '文档')?.key, '530659262')
  assert.equal(matchSchemaField(fields, '530659262')?.label, '文档')
  assert.equal(resolveSchemaFieldKey(fields, '标题'), 'title')
  assert.equal(matchSchemaField(fields, '没有') , undefined)
})

test('sanitizeTagValuesPatch maps labels and rejects read-only tag fields', () => {
  const pack: CollectionSchemaPack = {
    id: 'movie',
    label: '电影',
    fields: [
      { key: 'status', type: 'string', label: '状态', writable: true },
      { key: 'locked', type: 'string', label: '锁定', writable: false },
      { key: 'count', type: 'number', label: '计数', writable: true },
    ],
  }
  assert.deepEqual(sanitizeTagValuesPatch(pack, { 状态: '进行中', count: '2' }), { status: '进行中', count: 2 })
  assert.throws(() => sanitizeTagValuesPatch(pack, { 奥斯卡: true }), /unknown tag field/)
  assert.throws(() => sanitizeTagValuesPatch(pack, { locked: 'x' }), /field not writable: locked/)
  assert.throws(() => sanitizeTagValuesPatch(pack, { count: 'nope' }), /expected number/)
})

test('allocateRecordId is a short lowercase id; legacy page/task ids stay assignable', () => {
  const a = allocateRecordId()
  const b = allocateRecordId()
  assert.ok(isAllocatedRecordId(a))
  assert.ok(isAllocatedRecordId(b))
  assert.notEqual(a, b)
  assert.equal(isAssignableRecordId('p053'), true)
  assert.equal(isAssignableRecordId('task_x'), true)
  assert.equal(isAllocatedRecordId('p053'), false)
  assert.equal(isAssignableRecordId('../x'), false)
})
