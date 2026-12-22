/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement, type ComponentProps } from 'react'
import { afterEach, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ViewTemplatesPanel } from './view-templates-panel.tsx'
import { setPendingViewTemplateSelection } from './view-templates-api.ts'

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ViewTemplatesPanel dedicated workbench tab', () => {
  it('renders official built-ins (BIU官方) + custom view templates, duplicates built-in, edits tools/skills/prompt & saves without share UI', async () => {
    let savedViewsPayload: Array<Record<string, unknown>> = [
      {
        id: 'all',
        name: '全部代理',
        locked: false,
        viewRole: 'owner',
        recordTemplates: [
          {
            id: 'tpl_review',
            title: '代码审查官',
            emoji: '🔍',
            description: '严格代码审查',
            body: '# 初始审查提示词',
            agent: {
              baseMode: 'minimal',
              tools: ['bash', 'str_replace_editor'],
              extraTools: [],
              skills: [],
              runtime: '',
              provider: '',
              model: '',
              acpCommand: '',
              acpModel: '',
              acpConfigOptions: '',
            },
            createdAt: 100,
            updatedAt: 200,
          },
        ],
      },
    ]

    const postBodies: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined

        if (method === 'GET' && url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({ views: savedViewsPayload })
        }
        if (method === 'POST' && url.includes('/api/db/saved-views')) {
          postBodies.push(body ?? {})
          const upsert = Array.isArray(body?.upsert) ? (body.upsert[0] as Record<string, unknown>) : {}
          savedViewsPayload = savedViewsPayload.map((v) =>
            v.id === upsert.id ? { ...v, recordTemplates: upsert.recordTemplates } : v,
          )
          return jsonResponse({ ok: true, views: savedViewsPayload })
        }
        if (method === 'GET' && url.includes('/api/chat/config')) {
          return jsonResponse({
            toolCatalog: [
              { name: 'bash', description: 'Run shell commands', origin: 'core' },
              { name: 'str_replace_editor', description: 'Edit files', origin: 'core' },
              { name: 'db_read', description: 'Read BIU database record', origin: 'core' },
              { name: 'web_search', description: 'Search the web', origin: 'core' },
            ],
            modelCatalog: [
              { id: 'openai:gpt-4o', label: 'GPT-4o', provider: 'openai', model: 'gpt-4o' },
              { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat', provider: 'deepseek', model: 'deepseek-chat' },
            ],
          })
        }
        if (method === 'GET' && url.includes('/api/db/list?path=/skills')) {
          return jsonResponse({
            items: [
              {
                id: 'biu-orchestrate',
                title: '多代理协同编排',
                description: '派活、赛马与流水线编排技能',
                builtin: true,
              },
              {
                id: 'security-audit',
                title: '安全审计清单',
                description: '自定义安全审计技能',
                builtin: false,
              },
            ],
          })
        }
        if (method === 'GET' && url.includes('/api/chat/acp/presets')) {
          return jsonResponse({
            supported: true,
            presets: [{ id: 'agy', label: 'Antigravity', command: 'agy', args: ['acp'], available: true }],
          })
        }
        return jsonResponse({})
      }),
    )

    setPendingViewTemplateSelection('view-templates::agents::all', 'minimal')

    render(
      createElement(ViewTemplatesPanel, {
        paneId: 'view-templates::agents::all',
      } as unknown as ComponentProps<typeof ViewTemplatesPanel>),
    )

    // 1. Shows owning view path, editable permission badge, official BIU官方 notice, and NO share/collaborator UI
    await waitFor(() => {
      assert.ok(screen.getByTestId('vt-list-item-tpl_review'))
      assert.ok(screen.getByTestId('vt-skill-option-biu-orchestrate'))
    })
    assert.equal(screen.getByTestId('vt-view-path').textContent, '/views/agents::all')
    assert.match(screen.getByTestId('vt-view-perm-badge').textContent ?? '', /可编辑/)
    assert.ok(screen.getByTestId('vt-builtin-notice'))
    assert.match(screen.getByTestId('vt-template-status-badge').textContent ?? '', /BIU官方/)
    assert.equal((screen.getByTestId('vt-field-title') as HTMLInputElement).disabled, true)
    // No share / collaborator action buttons or shareScope controls
    assert.equal(Boolean(screen.queryByRole('button', { name: /分享|协作者|share/i })), false)
    assert.equal(Boolean(screen.queryByText(/shareScope/i)), false)

    // 2. Duplicate official built-in template into current view
    fireEvent.click(screen.getByTestId('vt-duplicate-builtin'))
    await waitFor(() => {
      assert.equal(postBodies.length, 1)
    })
    const dupTemplates = ((postBodies[0]?.upsert as Array<Record<string, unknown>>)[0]!.recordTemplates as Array<
      Record<string, unknown>
    >)
    assert.equal(dupTemplates.length, 2)
    const clonedId = String(dupTemplates[1]?.id)
    assert.match(clonedId, /^tpl_/)
    assert.equal((dupTemplates[1]?.agent as Record<string, unknown>).baseMode, 'minimal')

    // 3. Switch to custom template tpl_review, edit fields, check tools & skills, edit Markdown prompt, and Save
    fireEvent.click(screen.getByTestId('vt-list-item-tpl_review'))
    await waitFor(() => {
      assert.equal((screen.getByTestId('vt-field-title') as HTMLInputElement).value, '代码审查官')
    })

    fireEvent.change(screen.getByTestId('vt-field-title'), { target: { value: '资深审查官' } })
    fireEvent.change(screen.getByTestId('vt-field-runtime'), { target: { value: 'acp' } })
    fireEvent.click(screen.getByTestId('vt-acp-preset-agy'))
    fireEvent.change(screen.getByTestId('vt-field-acp-model'), { target: { value: 'gemini-helium' } })
    fireEvent.change(screen.getByTestId('vt-field-acp-config-options'), {
      target: { value: '{"thought_level":"high"}' },
    })
    fireEvent.click(screen.getByTestId('vt-tool-whitelist-db_read'))
    fireEvent.click(screen.getByTestId('vt-tool-extra-web_search'))
    fireEvent.click(screen.getByTestId('vt-skill-option-biu-orchestrate'))
    fireEvent.change(screen.getByTestId('vt-field-system-prompt'), {
      target: { value: '# 新版审查规范\n1. 检查权限边界\n2. 严禁硬编码密钥' },
    })

    fireEvent.click(screen.getByTestId('vt-save'))
    await waitFor(() => {
      assert.equal(postBodies.length, 2)
    })

    const updatedList = ((postBodies[1]?.upsert as Array<Record<string, unknown>>)[0]!.recordTemplates as Array<
      Record<string, unknown>
    >)
    const updatedReview = updatedList.find((item) => item.id === 'tpl_review')!
    assert.equal(updatedReview.title, '资深审查官')
    assert.equal(updatedReview.body, '# 新版审查规范\n1. 检查权限边界\n2. 严禁硬编码密钥')
    assert.deepEqual(updatedReview.agent, {
      baseMode: 'minimal',
      tools: ['bash', 'str_replace_editor', 'db_read'],
      extraTools: ['web_search'],
      skills: ['biu-orchestrate'],
      runtime: 'acp',
      provider: '',
      model: '',
      acpCommand: 'agy acp',
      acpModel: 'gemini-helium',
      acpConfigOptions: '{"thought_level":"high"}',
    })
  })

  it('displays locked/read-only permission status and disables editing/creating when view is locked or viewer-only', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({
            views: [
              {
                id: 'locked-v',
                name: '团队锁定视图',
                locked: true,
                viewRole: 'owner',
                recordTemplates: [
                  {
                    id: 'tpl_locked',
                    title: '锁定模板',
                    body: '只读提示词',
                    agent: { baseMode: 'standard', tools: [], extraTools: [], skills: [] },
                  },
                ],
              },
            ],
          })
        }
        if (url.includes('/api/chat/config')) {
          return jsonResponse({ toolCatalog: [], modelCatalog: [] })
        }
        if (url.includes('/api/db/list?path=/skills')) {
          return jsonResponse({ items: [] })
        }
        if (url.includes('/api/chat/acp/presets')) {
          return jsonResponse({ supported: false, presets: [] })
        }
        return jsonResponse({})
      }),
    )

    setPendingViewTemplateSelection('view-templates::agents::locked-v', 'tpl_locked')
    render(
      createElement(ViewTemplatesPanel, {
        paneId: 'view-templates::agents::locked-v',
      } as unknown as ComponentProps<typeof ViewTemplatesPanel>),
    )

    await waitFor(() => {
      assert.ok(screen.getByTestId('vt-readonly-notice'))
    })
    assert.match(screen.getByTestId('vt-view-perm-badge').textContent ?? '', /已锁定/)
    assert.equal((screen.getByTestId('vt-create-new') as HTMLButtonElement).disabled, true)
    assert.equal((screen.getByTestId('vt-field-title') as HTMLInputElement).disabled, true)
    assert.equal((screen.getByTestId('vt-field-system-prompt') as HTMLTextAreaElement).disabled, true)
    assert.equal((screen.getByTestId('vt-delete') as HTMLButtonElement).disabled, true)
  })

  it('disables editing and creating for read-only viewer role even when view is unlocked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({
            views: [
              {
                id: 'shared-readonly',
                name: '共享只读视图',
                locked: false,
                viewRole: 'viewer',
                recordTemplates: [
                  {
                    id: 'tpl_ro',
                    title: '只读模板',
                    body: '只读内容',
                    agent: { baseMode: 'standard', tools: [], extraTools: [], skills: [] },
                  },
                ],
              },
            ],
          })
        }
        if (url.includes('/api/chat/config')) return jsonResponse({ toolCatalog: [], modelCatalog: [] })
        if (url.includes('/api/db/list?path=/skills')) return jsonResponse({ items: [] })
        if (url.includes('/api/chat/acp/presets')) return jsonResponse({ supported: false, presets: [] })
        return jsonResponse({})
      }),
    )

    setPendingViewTemplateSelection('view-templates::agents::shared-readonly', 'tpl_ro')
    render(
      createElement(ViewTemplatesPanel, {
        paneId: 'view-templates::agents::shared-readonly',
      } as unknown as ComponentProps<typeof ViewTemplatesPanel>),
    )

    await waitFor(() => {
      assert.ok(screen.getByTestId('vt-readonly-notice'))
    })
    assert.match(screen.getByTestId('vt-view-perm-badge').textContent ?? '', /只读/)
    assert.equal((screen.getByTestId('vt-create-new') as HTMLButtonElement).disabled, true)
    assert.equal((screen.getByTestId('vt-field-title') as HTMLInputElement).disabled, true)
    assert.equal((screen.getByTestId('vt-field-system-prompt') as HTMLTextAreaElement).disabled, true)
  })
})
