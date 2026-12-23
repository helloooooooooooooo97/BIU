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
        <span className="fsdb-action-split">
          {renderDefault?.()}
          <ActivationScopeCell
            kind="skill"
            resourceId={String(record.id)}
            summary={String(record.activationScope ?? '')}
            disabled={busy}
            variant="caret"
            align="start"
          />
        </span>
      )
    }
    return renderDefault?.() ?? null
  },
}

describe('RecordActions activation popover & unified share action', () => {
  it('runs enable/disable directly on main button click and opens compact ActivationScopeCell popover from split caret with instant feedback', async () => {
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
      if (url.includes('/api/activations/set')) {
        return new Response(
          JSON.stringify({
            ok: true,
            effective: {
              enabled: true,
              targetMode: 'all',
              agentIds: [],
              source: 'personal',
              summary: '仅自己 · 全部代理',
              workspaceDefault: null,
              personalOverride: { enabled: true, targetMode: 'all', agentIds: [] },
              agentOnIds: [],
              agentOffIds: [],
            },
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

    // 主按钮直接触发一键启用，不拦截到浮窗
    fireEvent.click(screen.getByRole('button', { name: '启用 演示技能' }))
    assert.equal(onRunAction.mock.calls.length, 1)
    assert.equal(onRunAction.mock.calls[0]?.[1]?.id, 'enable')
    assert.equal(screen.queryByTestId('activation-scope-popover-skill-demo-skill'), null)

    // 点击分体小箭头打开「启用范围」配置浮窗
    fireEvent.click(screen.getByTestId('activation-scope-caret-skill-demo-skill'))
    await waitFor(() => {
      assert.ok(screen.getByTestId('activation-scope-popover-skill-demo-skill'))
    })
    assert.ok(fetchMock.mock.calls.some(([arg]) => String(arg).includes('/api/activations/resource')))

    // 浮窗内点击「已启用」立刻展示交付反馈，且切到 disable 时浮窗保持打开以便继续配代理范围
    await waitFor(() => {
      const btn = screen.getByRole('button', { name: '已启用' }) as HTMLButtonElement
      assert.equal(btn.disabled, false)
    })
    fireEvent.click(screen.getByRole('button', { name: '已启用' }))
    await waitFor(() => {
      assert.match(screen.getByTestId('activation-scope-feedback').textContent ?? '', /已启用/)
    })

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
    assert.equal(onRunAction.mock.calls.length, 2)
    assert.equal(onRunAction.mock.calls[1]?.[1]?.id, 'delete')
  })

  it('auto-closes plugin ActivationScopeCell popover after showing delivery confirmation', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/api/activations/resource')) {
        return new Response(
          JSON.stringify({
            kind: 'plugin',
            id: 'demo-plugin',
            canManageWorkspace: true,
            isPrivate: false,
            effective: {
              enabled: true,
              targetMode: 'all',
              agentIds: [],
              source: 'personal',
              summary: '仅自己',
              workspaceDefault: null,
              personalOverride: { enabled: true, targetMode: 'all', agentIds: [] },
              agentOnIds: [],
              agentOffIds: [],
            },
            agents: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/activations/set')) {
        return new Response(
          JSON.stringify({
            ok: true,
            effective: {
              enabled: true,
              targetMode: 'all',
              agentIds: [],
              source: 'workspace',
              summary: '空间默认',
              workspaceDefault: { enabled: true, targetMode: 'all', agentIds: [] },
              personalOverride: null,
              agentOnIds: [],
              agentOffIds: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })

    render(
      <ActivationScopeCell
        kind="plugin"
        resourceId="demo-plugin"
        summary="仅自己"
        variant="caret"
      />,
    )

    fireEvent.click(screen.getByTestId('activation-scope-caret-plugin-demo-plugin'))
    await waitFor(() => {
      const btn = screen.getByRole('button', { name: '停用' }) as HTMLButtonElement
      assert.equal(btn.disabled, false)
    })

    fireEvent.click(screen.getByRole('button', { name: '停用' }))
    await waitFor(() => {
      assert.match(screen.getByTestId('activation-scope-feedback').textContent ?? '', /已停用/)
    })
    await waitFor(
      () => {
        assert.equal(Boolean(screen.queryByTestId('activation-scope-popover-plugin-demo-plugin')), false)
      },
      { timeout: 1500 },
    )
  })

  it('opens shield batch-grant popover to batch-enable by channel and agent view without dynamic inheritance', async () => {
    const batchBodies: Array<Record<string, unknown>> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/api/db/member-views')) {
        return new Response(
          JSON.stringify({
            channels: [{ id: 'ch-prod', name: '产品研发群', memberCount: 3, accessMode: 'private' }],
            views: [{ id: 'mv-core', name: '核心成员', memberCount: 2 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/db/saved-views?path=%2Fagents')) {
        return new Response(
          JSON.stringify({
            views: [{ id: 'av-code', name: '研发代理视图' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/activations/resource')) {
        return new Response(
          JSON.stringify({
            kind: 'skill',
            id: 'release-check',
            canManageWorkspace: true,
            isPrivate: false,
            effective: {
              enabled: true,
              targetMode: 'all',
              agentIds: [],
              source: 'personal',
              summary: '仅自己 · 全部代理',
              workspaceDefault: null,
              personalOverride: null,
              agentOnIds: [],
              agentOffIds: [],
            },
            agents: [{ id: 'ag-1', title: '评审助手' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/db/list?path=%2Fagents&view_id=av-code')) {
        return new Response(
          JSON.stringify({ items: [{ id: 'ag-1' }, { id: 'ag-2' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/activations/batch')) {
        batchBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(
          JSON.stringify({ ok: true, enabled: true, updatedAccounts: 3, updatedAgents: 2, skipped: 0 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })

    render(
      <ActivationScopeCell
        kind="skill"
        resourceId="release-check"
        summary="仅自己"
        variant="shield"
      />,
    )

    fireEvent.click(screen.getByTestId('activation-batch-shield-skill-release-check'))
    await waitFor(() => {
      assert.ok(screen.getByText('产品研发群'))
      assert.ok(screen.getByText('研发代理视图'))
    })

    fireEvent.click(screen.getByText('产品研发群'))
    fireEvent.click(screen.getByText('研发代理视图'))
    fireEvent.click(screen.getByRole('button', { name: '批量开启 (2)' }))

    await waitFor(() => {
      assert.match(screen.getByTestId('activation-batch-feedback').textContent ?? '', /已为 3 位成员、2 个代理开启/)
    })
    assert.equal(batchBodies.length, 1)
    assert.deepEqual(batchBodies[0], {
      resourceKind: 'skill',
      resourceId: 'release-check',
      enabled: true,
      channelIds: ['ch-prod'],
      accountIds: [],
      agentIds: ['ag-1', 'ag-2'],
    })

    await waitFor(
      () => {
        assert.equal(Boolean(screen.queryByTestId('activation-batch-popover-skill-release-check')), false)
      },
      { timeout: 1500 },
    )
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
    await import('./share-popover.tsx')
    fireEvent.click(shareBtn)
    await waitFor(
      () => {
        assert.ok(screen.getByTestId('fsdb-share-panel'))
      },
      { timeout: 10_000 },
    )
  }, 20_000)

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
      labelField: 'title',
      fields: {
        createdAt: { type: 'datetime', label: '创建时间' },
        updatedAt: { type: 'datetime', label: '更新时间' },
        title: { type: 'string', label: '标题' },
      },
      actions: [
        { id: 'stop', label: '停止', placement: ['row'] },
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

  it('renders chrome.EmptyActions fallback when no row action or share button is visible', () => {
    const pluginSchema: CollectionSchema = {
      labelField: 'title',
      fields: baseFields,
      actions: [
        { id: 'start', label: '运行', when: { installed: true, running: false }, placement: ['row'] },
        { id: 'pack', label: '安装', when: { sandbox: true, installed: false, canManagePackage: true }, placement: ['row'] },
      ],
    }

    render(
      <RecordActions
        row={{ id: 'page-browser', title: '浏览器', builtin: true, sandbox: true, installed: false }}
        paintSchema={pluginSchema}
        chrome={{
          EmptyActions: ({ record }) => (
            <span data-testid="empty-action-hint">
              {record.builtin ? '未安装（需超管安装）' : '未安装'}
            </span>
          ),
        }}
        useChrome
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        share={{ collectionPath: '/plugins', localOnly: false }}
        onRunAction={() => undefined}
      />,
    )

    assert.equal(screen.getByTestId('empty-action-hint').textContent, '未安装（需超管安装）')
  })

  it('renders uninstall_mine danger button and hides share button for detached plugins', () => {
    const pluginSchema: CollectionSchema = {
      labelField: 'title',
      fields: baseFields,
      actions: [
        { id: 'start', label: '运行', when: { installed: true, running: false }, placement: ['row'] },
        { id: 'uninstall', label: '卸载', tone: 'danger', when: { installed: true, canManagePackage: true }, placement: ['row'] },
        { id: 'uninstall_mine', label: '移除副本', tone: 'danger', when: { installed: true, detached: true }, placement: ['row'] },
      ],
    }

    render(
      <RecordActions
        row={{ id: 'code-factory', title: '代码工厂', installed: true, running: false, detached: true }}
        paintSchema={pluginSchema}
        useChrome={false}
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        share={{ collectionPath: '/plugins', localOnly: false }}
        onRunAction={() => undefined}
      />,
    )

    assert.ok(screen.getByRole('button', { name: '移除副本 代码工厂' }))
    assert.equal(screen.queryByTestId('fsdb-row-share-code-factory'), null)
  })

  it('matches action.when strictly for MCP and Skills records (enabled/disabled/builtin)', () => {
    const mcpSchema: CollectionSchema = {
      labelField: 'title',
      fields: {
        ...baseFields,
        enabled: { type: 'boolean', label: '已启用' },
        builtin: { type: 'boolean', label: '内置' },
        status: { type: 'select', label: '状态', enum: ['idle', 'connecting', 'ready', 'error'] },
      },
      actions: [
        { id: 'enable', label: '启用', when: { builtin: false, enabled: false } },
        { id: 'disable', label: '停用', when: { builtin: false, enabled: true } },
        { id: 'uninstall', label: '删除', tone: 'danger', when: { builtin: false } },
      ],
    }

    const onRun = vi.fn()
    const { rerender } = render(
      <RecordActions
        row={{ id: 'safety-agent-os', title: 'safety-agent-os', enabled: true, builtin: false, status: 'error' }}
        paintSchema={mcpSchema}
        chrome={skillChrome}
        useChrome
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        onRunAction={onRun}
      />,
    )
    assert.equal(screen.queryByRole('button', { name: '启用 safety-agent-os' }), null)
    fireEvent.click(screen.getByRole('button', { name: '停用 safety-agent-os' }))
    assert.equal(onRun.mock.calls[0]?.[1]?.id, 'disable')

    rerender(
      <RecordActions
        row={{ id: 'safety-agent-os', title: 'safety-agent-os', enabled: false, builtin: false, status: 'idle' }}
        paintSchema={mcpSchema}
        chrome={skillChrome}
        useChrome
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        onRunAction={onRun}
      />,
    )
    assert.equal(screen.queryByRole('button', { name: '停用 safety-agent-os' }), null)
    fireEvent.click(screen.getByRole('button', { name: '启用 safety-agent-os' }))
    assert.equal(onRun.mock.calls[1]?.[1]?.id, 'enable')

    rerender(
      <RecordActions
        row={{ id: 'echo', title: 'echo', enabled: true, builtin: true, status: 'ready' }}
        paintSchema={mcpSchema}
        chrome={skillChrome}
        useChrome
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        onRunAction={onRun}
      />,
    )
    assert.equal(screen.queryByRole('button', { name: /启用|停用|删除/ }), null)

    const builtinSkillSchema: CollectionSchema = {
      labelField: 'title',
      fields: {
        ...baseFields,
        enabled: { type: 'boolean', label: '已启用' },
        builtin: { type: 'boolean', label: '内置' },
      },
      actions: [
        { id: 'enable', label: '启用', when: { enabled: false, builtin: false } },
        { id: 'disable', label: '停用', when: { enabled: true, builtin: false } },
        { id: 'delete', label: '删除', tone: 'danger', when: { builtin: false } },
      ],
    }

    rerender(
      <RecordActions
        row={{ id: 'biu-orchestrate', title: 'BIU 多代理编排指南', enabled: true, builtin: true }}
        paintSchema={builtinSkillSchema}
        chrome={skillChrome}
        useChrome
        busy={false}
        nested={false}
        labelOf={(r) => String(r.title ?? r.id)}
        onRunAction={onRun}
      />,
    )
    assert.equal(screen.queryByRole('button', { name: /启用|停用|删除/ }), null)
  })
})
