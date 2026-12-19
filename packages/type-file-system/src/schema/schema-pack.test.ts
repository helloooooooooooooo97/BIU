import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  SCHEMA_FIELD_ALLOWED_KEYS,
  SCHEMA_FIELD_ECHO_KEYS,
  findUnknownSchemaFieldKeys,
  normalizeSchemaPack,
  parseAtomicFields,
} from './schema-pack.ts'

test('parseAtomicFields rejects unknown key "summary" with actionable hint', () => {
  assert.throws(
    () => parseAtomicFields([{ key: 'priority', label: '优先级', type: 'string', summary: '重要程度' }]),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /unknown field key\(s\) on "优先级": summary/)
      assert.match(err.message, /use "description" instead of "summary"/)
      assert.match(err.message, /Allowed: key, label, type, writable, deleted, description, enum, enumLabels, views/)
      return true
    },
  )
})

test('parseAtomicFields rejects unknown key "options" with hint to use "enum"', () => {
  assert.throws(
    () => parseAtomicFields([{ key: 'status', label: '状态', type: 'select', options: ['待办', '完成'] }]),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /unknown field key\(s\) on "状态": options/)
      assert.match(err.message, /use "enum" instead of "options"/)
      assert.match(err.message, /Allowed:/)
      return true
    },
  )
})

test('parseAtomicFields rejects arbitrary unknown keys and reports multiple hints together', () => {
  assert.throws(
    () =>
      parseAtomicFields([
        { key: 'lane', label: '泳道', type: 'select', desc: '说明', fooBar: 123, options: ['A'] },
      ]),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /unknown field key\(s\) on "泳道": desc, fooBar, options/)
      assert.match(err.message, /use "description" instead of "desc"/)
      assert.match(err.message, /use "enum" instead of "options"/)
      return true
    },
  )
})

test('parseAtomicFields accepts all canonical allowed keys', () => {
  const parsed = parseAtomicFields([
    {
      key: 'priority',
      label: '优先级',
      type: 'select',
      writable: false,
      deleted: true,
      description: '  任务优先级  ',
      enum: ['P0', 'P1'],
      enumLabels: { P0: '紧急', P1: '高', P2: '不在枚举里应过滤' },
      views: [{ id: 'v1', name: '徽章', code: 'return null' }],
    },
  ])
  assert.deepEqual(parsed, [
    {
      key: 'priority',
      label: '优先级',
      type: 'select',
      writable: false,
      deleted: true,
      description: '任务优先级',
      enum: ['P0', 'P1'],
      enumLabels: { P0: '紧急', P1: '高' },
      views: [{ id: 'v1', name: '徽章', code: 'return null' }],
    },
  ])
})

test('parseAtomicFields accepts and strips read-back echo keys', () => {
  const parsed = parseAtomicFields([
    {
      key: 'status',
      label: '状态',
      type: 'select',
      enum: ['待办', '完成'],
      observedOptions: ['待办'],
      example: '待办',
    },
  ])
  assert.deepEqual(parsed, [
    {
      key: 'status',
      label: '状态',
      type: 'select',
      writable: true,
      enum: ['待办', '完成'],
    },
  ])
})

test('parseAtomicFields reports unknown key "name" before empty field key check', () => {
  assert.throws(
    () => parseAtomicFields([{ name: '分类', type: 'string' }]),
    /use "label" instead of "name"/,
  )
})

test('findUnknownSchemaFieldKeys ignores allowed and echo keys', () => {
  const clean: Record<string, unknown> = {}
  for (const k of [...SCHEMA_FIELD_ALLOWED_KEYS, ...SCHEMA_FIELD_ECHO_KEYS]) clean[k] = true
  assert.deepEqual(findUnknownSchemaFieldKeys(clean), { unknownKeys: [], hints: [] })
  assert.deepEqual(findUnknownSchemaFieldKeys({ options: ['a'], mystery: 1 }), {
    unknownKeys: ['options', 'mystery'],
    hints: ['use "enum" instead of "options"'],
  })
})

test('normalizeSchemaPack remains tolerant of unknown keys in legacy persisted rows', () => {
  const pack = normalizeSchemaPack({
    id: 'legacy-tag',
    label: '旧标签',
    fields: [
      { key: 'status', label: '状态', type: 'select', enum: ['A', 'B'], summary: '旧字段', extraLegacy: true },
    ],
  })
  assert.deepEqual(pack?.fields, [
    { key: 'status', label: '状态', type: 'select', writable: true, enum: ['A', 'B'] },
  ])
})
