import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ActivationScopeCell } from '@biu/biu-ui/activation-scope-cell'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { RecordActions } from './browser-row-controls.tsx'
import { hasRowActionColumn } from './fsdb-cells.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const baseFields = {
  ...REQUIRED_RECORD_FIELDS,
  title: { type: 'string' as const, label: '名称' },
}

const skillSchema: CollectionSchema = {
  fields: {
    ...baseFields,
    enabled: { type: 'boolean', label: '已启用' },
  },
  actions: [
    { id: 'enable', label: '启用', when: { enabled: false } },
    { id: 'disable', label: '停用', when: { enabled: true } },
    { id: 'delete', label: '删除', tone: 'danger' },
  ],
  records: { share: true },
}

const skillChrome: CollectionChrome = {
  Action({ action, record, busy, renderDefault }) {
    if (action.id === 'enable' || action.id === 'disable') {
      return (
        <ActivationScopeCell
          kind="skill"
          resourceId={String(record.id)}
          summary={String(record.activationScope ?? '')}
          disabled={busy}
          trigger={renderDefault?.({ onClick: (e) => e.stopPropagation() })}
          align="end"
        />
      )
    }
    return renderDefault?.() ?? null
  },
}

describe('RecordActions activation popover & unified share action', () => {
  it('opens ActivationScopeCell popover from enable/disable action without silent toggle and keeps it open across enable->disable', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/api/activations/resource')) {
        return new Response(
          JSON.stringify({
            kind: 'skill',
            id: 'demo-skill',
            canManageWorkspace: true,
            isPrivate: false,
            effective: {
              enabled: false,
              targetMode: 'all',
              agentIds: [],
              source: 'off',
              summary: '停用',
              workspaceDefault: null,
              personalOverride: null,
              agentOnIds: [],
              agentOffIds: [],
            },
            agents: [{ id: 'a1', title: '写作助手' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })

    const onRunAction = vi.fn()
    const rowOff: DbRecord = { id: 'demo-skill', title: '演示技能', enabled: false, activationScope: '停用' }
    const { rerender } = render(
      <RecordActions
        row={rowOff}
        paintSchema={skillSchema}
        chrome={skillChrome}
        useChrome
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        share={{ collectionPath: '/skills', localOnly: false }}
        onRunAction={onRunAction}
      />,
    )

    // 顺序：启用 -> 分享 -> 删除（危险动作靠右）
    const buttons = screen.getAllByRole('button').map((el) => el.textContent?.trim())
    assert.deepEqual(buttons, ['启用', '分享', '删除'])

    // 点击「启用」弹出启用范围浮窗，不直接触发静默 onRunAction
    fireEvent.click(screen.getByRole('button', { name: '启用 演示技能' }))
    await waitFor(() => {
      assert.ok(screen.getByTestId('activation-scope-popover-skill-demo-skill'))
    })
    assert.equal(onRunAction.mock.calls.length, 0)
    assert.ok(fetchMock.mock.calls.some(([arg]) => String(arg).includes('/api/activations/resource')))

    // 当行状态从 enabled=false 切换为 enabled=true（action.id 从 enable 切到 disable）时，浮窗保持打开不卸载
    const rowOn: DbRecord = { id: 'demo-skill', title: '演示技能', enabled: true, activationScope: '仅自己 · 全部代理' }
    rerender(
      <RecordActions
        row={rowOn}
        paintSchema={skillSchema}
        chrome={skillChrome}
        useChrome
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        share={{ collectionPath: '/skills', localOnly: false }}
        onRunAction={onRunAction}
      />,
    )
    assert.ok(screen.getByTestId('activation-scope-popover-skill-demo-skill'))
    assert.ok(screen.getByRole('button', { name: '停用 演示技能' }))

    // 点击「删除」仍直接走 onRunAction
    fireEvent.click(screen.getByRole('button', { name: '删除 演示技能' }))
    assert.equal(onRunAction.mock.calls.length, 1)
    assert.equal(onRunAction.mock.calls[0]?.[1]?.id, 'delete')
  })

  it('renders unified share action for shareable collections with no schema actions and opens SharePanel on click', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({ share: null, inheritedShare: null, allowExternalShare: true }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const pagesSchema: CollectionSchema = {
      fields: { ...baseFields },
      actions: [],
      records: { share: true },
    }
    assert.equal(hasRowActionColumn('/pages', pagesSchema), true)
    assert.equal(hasRowActionColumn('/notices', { fields: { ...baseFields }, actions: [], records: { share: false } }), false)

    render(
      <RecordActions
        row={{ id: 'p1', title: '设计文档' }}
        paintSchema={pagesSchema}
        useChrome={false}
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        share={{ collectionPath: '/pages', localOnly: true }}
        onRunAction={() => undefined}
      />,
    )

    const shareBtn = screen.getByTestId('fsdb-row-share-p1')
    assert.equal(shareBtn.textContent?.trim(), '分享')
    fireEvent.click(shareBtn)
    await waitFor(() => {
      assert.ok(screen.getByTestId('fsdb-share-panel'))
    })
  })

  it('hides share action for builtin plugins while showing it for installed non-builtin plugins', () => {
    const pluginSchema: CollectionSchema = {
      fields: { ...baseFields },
      actions: [],
      records: { share: true },
    }
    const { rerender } = render(
      <RecordActions
        row={{ id: 'builtin-p', title: '内置插件', builtin: true }}
        paintSchema={pluginSchema}
        useChrome={false}
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        share={{ collectionPath: '/plugins', localOnly: false }}
        onRunAction={() => undefined}
      />,
    )
    assert.equal(screen.queryByTestId('fsdb-row-share-builtin-p'), null)

    rerender(
      <RecordActions
        row={{ id: 'custom-p', title: '自定义插件', builtin: false }}
        paintSchema={pluginSchema}
        useChrome={false}
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        share={{ collectionPath: '/plugins', localOnly: false }}
        onRunAction={() => undefined}
      />,
    )
    assert.ok(screen.getByTestId('fsdb-row-share-custom-p'))
  })

  it('renders /data overview rows with unified fsdb-action-btn pills, real source share targets, and hides share on /channels', () => {
    const dataSchema: CollectionSchema = {
      fields: { ...baseFields },
      actions: [
        { id: 'add-child', label: '添加', collection: '/pages' },
        { id: 'delete', label: '删除', tone: 'danger', collection: '/pages' },
        { id: 'chat', label: '聊天', collection: '/agents' },
        { id: 'fork', label: '分叉', collection: '/agents' },
      ],
      records: { share: true },
    }
    const { container, rerender } = render(
      <RecordActions
        row={{
          id: 'pages::p-1',
          sourceId: 'p-1',
          tablePath: '/pages',
          title: '未命名页面',
          actionIds: ['add-child', 'delete'],
        }}
        paintSchema={dataSchema}
        useChrome={false}
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        share={{ collectionPath: '/data', localOnly: false }}
        onRunAction={() => undefined}
      />,
    )

    const buttons = screen.getAllByRole('button')
    assert.deepEqual(
      buttons.map((el) => el.textContent?.trim()),
      ['添加', '分享', '删除'],
    )
    for (const btn of buttons) {
      assert.ok(btn.classList.contains('fsdb-action-btn'))
      assert.equal(btn.classList.contains('tasks-icon-btn'), false)
    }
    // 分享按钮绑定的是真实源记录 ID（p-1），而不是带表前缀的 pages::p-1
    assert.ok(screen.getByTestId('fsdb-row-share-p-1'))
    assert.equal(container.querySelector('.tasks-icon-btn'), null)

    // /channels 在 /data 中不展示分享按钮
    rerender(
      <RecordActions
        row={{
          id: 'channels::ch-1',
          sourceId: 'ch-1',
          tablePath: '/channels',
          title: 'lulu',
          actionIds: [],
        }}
        paintSchema={dataSchema}
        useChrome={false}
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        share={{ collectionPath: '/data', localOnly: false }}
        onRunAction={() => undefined}
      />,
    )
    assert.equal(screen.queryByTestId('fsdb-row-share-ch-1'), null)
    assert.equal(screen.queryAllByRole('button').length, 0)
  })

  it('shows spinner, is-loading class, aria-busy, and active loading label on the running action button only', () => {
    const pluginSchema: CollectionSchema = {
      path: '/plugins',
      label: '插件',
      labelField: 'title',
      fields: { title: { type: 'string', label: '标题' } },
      actions: [
        { id: 'stop', label: '停止', placement: ['row'], tone: 'default' },
        { id: 'uninstall', label: '卸载', placement: ['row'], tone: 'danger' },
      ],
    }

    render(
      <RecordActions
        row={{ id: 'demo-plugin', title: '视频编排' }}
        paintSchema={pluginSchema}
        useChrome={false}
        busy={true}
        busyActionId="stop"
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        onRunAction={() => undefined}
      />,
    )

    const stopBtn = screen.getByRole('button', { name: '停止中… 视频编排' }) as HTMLButtonElement
    const uninstallBtn = screen.getByRole('button', { name: '卸载 视频编排' }) as HTMLButtonElement

    assert.equal(stopBtn.disabled, true)
    assert.equal(stopBtn.classList.contains('is-loading'), true)
    assert.equal(stopBtn.getAttribute('aria-busy'), 'true')
    assert.ok(stopBtn.querySelector('.fsdb-action-spinner'))
    assert.equal(stopBtn.textContent?.trim(), '停止中…')

    assert.equal(uninstallBtn.disabled, true)
    assert.equal(uninstallBtn.classList.contains('is-loading'), false)
    assert.equal(uninstallBtn.getAttribute('aria-busy'), null)
    assert.equal(uninstallBtn.querySelector('.fsdb-action-spinner'), null)
    assert.equal(uninstallBtn.textContent?.trim(), '卸载')
  })
})
