// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { resolveAcpCliIconKey } from '@biu/biu-ui/acp-cli-icon'
import type { DbRecord } from '@biu/type-file-system'
import { listedColumnKeys } from '../host/db-query-helpers.ts'
import { AGENTS_COLLECTION_PATH } from './database-path.ts'
import { RecordTitle } from './browser-row-title.tsx'

afterEach(() => {
  cleanup()
})

function renderRowTitle(row: DbRecord) {
  return render(
    <RecordTitle
      row={row}
      label={String(row.title ?? row.id)}
      treeOn={false}
      collapsed={true}
      onToggleCollapsed={() => undefined}
      pick={{}}
      onOpenSplit={() => undefined}
      onOpenRow={() => undefined}
      onWriteEmoji={() => undefined}
      toolsArmed
    />,
  )
}

test('RecordTitle renders BIU native runtime icon at the far right of title badges for native agents', () => {
  const { container } = renderRowTitle({
    id: 'ag-native',
    title: '测试1',
    mascot: { shape: 'pebble', color: 'blue', eye: 1 },
    runtime: 'native',
    shareScope: 'personal',
    shareRole: 'manage',
  })

  const badges = container.querySelector('.fsdb-title-badges')
  assert.ok(badges)
  const children = Array.from(badges.children)
  assert.equal(children.length, 3)
  assert.equal(children[0]?.getAttribute('data-testid'), 'fsdb-title-scope-icon')
  assert.equal(children[1]?.getAttribute('data-testid'), 'fsdb-title-role-icon')
  assert.equal(children[2]?.getAttribute('data-testid'), 'fsdb-title-native-icon')
  assert.ok(children[2]?.querySelector('[data-biu-official-avatar="brand-mark"]'))
})

test('RecordTitle renders matching ACP CLI icon at the far right of title column for ACP agents', () => {
  const geminiView = renderRowTitle({
    id: 'ag-gemini',
    title: '橙囊安',
    mascot: { shape: 'oval', color: 'orange', eye: 0 },
    runtime: 'acp',
    acpPreset: 'gemini',
    acpCommand: 'gemini --acp',
    shareScope: 'personal',
    shareRole: 'manage',
  })
  const geminiBadge = geminiView.container.querySelector('[data-testid="fsdb-title-acp-icon"]')
  assert.ok(geminiBadge)
  assert.equal(geminiBadge.getAttribute('data-dock-tip'), 'Gemini')
  assert.ok(geminiBadge.querySelector('svg[data-acp-icon="gemini"]'))
  cleanup()

  // Also works in /data overview without acpPreset, resolving from full acpCommand line
  const agyView = renderRowTitle({
    id: 'agents::ag-agy',
    sourceId: 'ag-agy',
    tablePath: AGENTS_COLLECTION_PATH,
    title: 'VC调研·模型层',
    runtime: 'acp',
    acpCommand: 'agy acp',
  })
  const agyBadge = agyView.container.querySelector('[data-testid="fsdb-title-acp-icon"]')
  assert.ok(agyBadge)
  assert.equal(agyBadge.getAttribute('data-dock-tip'), 'Antigravity')
  assert.ok(agyBadge.querySelector('svg[data-acp-icon="agy"]'))
})

test('RecordTitle omits runtime badge for non-agent records', () => {
  const { container } = renderRowTitle({
    id: 'page-1',
    tablePath: '/pages',
    title: '普通页面',
    shareScope: 'workspace',
    shareRole: 'edit',
  })

  assert.equal(container.querySelector('[data-testid="fsdb-title-native-icon"]'), null)
  assert.equal(container.querySelector('[data-testid="fsdb-title-acp-icon"]'), null)
  assert.ok(container.querySelector('[data-testid="fsdb-title-scope-icon"]'))
  assert.ok(container.querySelector('[data-testid="fsdb-title-role-icon"]'))
})

test('resolveAcpCliIconKey resolves full command lines and listedColumnKeys keeps runtime companions', () => {
  assert.equal(resolveAcpCliIconKey(undefined, 'agy acp'), 'agy')
  assert.equal(resolveAcpCliIconKey(undefined, 'gemini --acp'), 'gemini')
  assert.equal(resolveAcpCliIconKey(undefined, 'npx -y @zed-industries/codex-acp'), 'codex')
  assert.equal(resolveAcpCliIconKey(undefined, 'cursor-agent acp'), 'cursor')
  assert.equal(resolveAcpCliIconKey(undefined, 'opencode acp'), 'opencode')

  const keys = listedColumnKeys(['title'], 'title')
  assert.ok(keys?.includes('runtime'))
  assert.ok(keys?.includes('acpCommand'))
  assert.ok(keys?.includes('acpPreset'))
})
