import assert from 'node:assert/strict'
import { test } from 'vitest'
import { buildInspectorTools, isToolActiveForSession, toolSourceOf } from './inspector.ts'

test('toolSourceOf tags minimal / db / plugin / store', () => {
  assert.equal(toolSourceOf('bash'), 'minimal')
  assert.equal(toolSourceOf('str_replace_editor'), 'minimal')
  assert.equal(toolSourceOf('db_action'), 'db')
  assert.equal(toolSourceOf('db_list'), 'db')
  assert.equal(toolSourceOf('fs_read'), 'plugin')
  assert.equal(toolSourceOf('gomoku_move', 'store'), 'store')
})

test('minimal unlocks extras; standard includes store tools', () => {
  assert.equal(
    isToolActiveForSession({
      name: 'bash',
      mode: 'minimal',
      pinnedExtras: [],
    }),
    true,
  )
  assert.equal(
    isToolActiveForSession({
      name: 'db_action',
      mode: 'minimal',
      pinnedExtras: [],
    }),
    false,
  )
  assert.equal(
    isToolActiveForSession({
      name: 'db_action',
      mode: 'minimal',
      pinnedExtras: ['db_action'],
    }),
    true,
  )
  assert.equal(
    isToolActiveForSession({
      name: 'fs_read',
      mode: 'minimal',
      pinnedExtras: ['fs_read'],
    }),
    true,
  )
  assert.equal(
    isToolActiveForSession({
      name: 'gomoku_move',
      mode: 'standard',
      pinnedExtras: [],
      origin: 'store',
    }),
    true,
  )
  assert.equal(
    isToolActiveForSession({
      name: 'gomoku_move',
      mode: 'minimal',
      pinnedExtras: [],
      origin: 'store',
    }),
    false,
  )
  assert.equal(
    isToolActiveForSession({
      name: 'db_list',
      mode: 'file',
      pinnedExtras: [],
    }),
    true,
  )
  assert.equal(
    isToolActiveForSession({
      name: 'bash',
      mode: 'file',
      pinnedExtras: ['bash'],
    }),
    false,
  )
  assert.equal(
    isToolActiveForSession({
      name: 'fs_read',
      mode: 'file',
      pinnedExtras: ['fs_read'],
    }),
    false,
  )
})

test('buildInspectorTools marks configurable plugin tools in minimal mode', () => {
  const rows = buildInspectorTools(
    [
      { name: 'bash', description: 'shell' },
      { name: 'db_action', description: 'run collection action' },
      { name: 'fs_read', description: 'read file' },
      { name: 'gomoku_move', description: 'play', origin: 'store' },
    ],
    { mode: 'minimal', pinnedExtras: [] },
  )
  assert.equal(rows.find((row) => row.name === 'bash')?.active, true)
  assert.equal(rows.find((row) => row.name === 'bash')?.configurable, false)
  assert.equal(rows.find((row) => row.name === 'db_action')?.active, false)
  assert.equal(rows.find((row) => row.name === 'fs_read')?.active, false)
  assert.equal(rows.find((row) => row.name === 'fs_read')?.configurable, true)
  assert.equal(rows.find((row) => row.name === 'gomoku_move')?.active, false)
  assert.equal(rows.find((row) => row.name === 'gomoku_move')?.configurable, false)
})

test('plan mode activates only read-only / plan-control tools and blocks bash, str_replace_editor, and mutating tools', () => {
  // Static plan-mode fallback (without host-tools callback)
  for (const allowed of ['db_read', 'db_list', 'db_stat', 'fs_read', 'web_search', 'clock_now', 'goal_complete', 'context_compact_submit']) {
    assert.equal(
      isToolActiveForSession({ name: allowed, mode: 'plan', pinnedExtras: [] }),
      true,
      `expected ${allowed} active in plan mode`,
    )
  }
  for (const blocked of ['bash', 'str_replace_editor', 'db_update', 'db_delete', 'fs_write', 'gomoku_move']) {
    assert.equal(
      isToolActiveForSession({
        name: blocked,
        mode: 'plan',
        pinnedExtras: [blocked],
        origin: blocked === 'gomoku_move' ? 'store' : 'core',
      }),
      false,
      `expected ${blocked} inactive in plan mode even when pinned`,
    )
  }

  // With host-tools isPlanModeAllowed callback, custom readOnly tools are honored and bash/str_replace_editor stay inactive
  const rows = buildInspectorTools(
    [
      { name: 'bash', description: 'shell' },
      { name: 'str_replace_editor', description: 'editor' },
      { name: 'db_read', description: 'read record' },
      { name: 'db_update', description: 'update record' },
      { name: 'custom_lookup', description: 'readonly lookup' },
      { name: 'custom_mutate', description: 'mutate state' },
    ],
    {
      mode: 'plan',
      pinnedExtras: ['bash', 'custom_mutate'],
      isPlanModeAllowed: (name) => name === 'db_read' || name === 'custom_lookup',
    },
  )
  assert.equal(rows.find((row) => row.name === 'bash')?.active, false)
  assert.equal(rows.find((row) => row.name === 'str_replace_editor')?.active, false)
  assert.equal(rows.find((row) => row.name === 'db_read')?.active, true)
  assert.equal(rows.find((row) => row.name === 'db_update')?.active, false)
  assert.equal(rows.find((row) => row.name === 'custom_lookup')?.active, true)
  assert.equal(rows.find((row) => row.name === 'custom_mutate')?.active, false)
  assert.equal(
    rows.every((row) => row.configurable === false),
    true,
    'plan mode rows must not be marked configurable as minimal pinned extras',
  )
})

test('inspector tool sources do not use a live type', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const src = readFileSync(resolve(import.meta.dirname, './inspector.ts'), 'utf8')
  const dialog = readFileSync(resolve(import.meta.dirname, '../../../web-session-view/src/web/session-config-dialog.tsx'), 'utf8')
  const approvals = readFileSync(resolve(import.meta.dirname, '../web/approvals.tsx'), 'utf8')
  const zhLocale = readFileSync(resolve(import.meta.dirname, '../web/locales/zh-CN.ts'), 'utf8')
  assert.doesNotMatch(src, /Live 调度/)
  assert.doesNotMatch(src, /id: 'live'/)
  assert.match(src, /id: 'db'/)
  assert.doesNotMatch(dialog, /'live'/)
  assert.match(approvals, /id: 'file'/)
  assert.match(approvals, /label: t\('agentMode\.file'\)/)
  assert.match(zhLocale, /'agentMode\.file': '数据'/)
  assert.match(approvals, /CircleStackIcon/)
  assert.doesNotMatch(zhLocale, /'agentMode\.file': '文件'/)
  assert.doesNotMatch(approvals, /FolderIcon/)
  assert.match(approvals, /id: 'minimal'/)
  assert.match(approvals, /id: 'standard'/)
  assert.doesNotMatch(src, /listSummaries/)
  assert.doesNotMatch(src, /sessions\.require/)
})
