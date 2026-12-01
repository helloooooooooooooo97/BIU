import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { ShellSettingsPublicPlugins } from './shell-settings-public-plugins.tsx'

test('ShellSettingsPublicPlugins renders pending submissions, approves public plugins, and shows published list', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = []
  let approved = false
  const origFetch = globalThis.fetch
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })
    if (url.endsWith('/api/plugin-store/admin/public-plugins')) {
      return new Response(
        JSON.stringify({
          submissions: [
            {
              id: 'psub_1',
              pluginId: 'community-calc',
              versionHash: 'abcdef123456',
              versionLabel: 'v1',
              workspaceId: 'ws_1',
              submittedBy: 'acc_dev',
              submitterName: 'DevA',
              note: '首个公开版',
              status: approved ? 'approved' : 'pending',
              promoteBuiltin: false,
              reviewedBy: approved ? 'acc_admin' : '',
              reviewNote: '',
              manifest: { id: 'community-calc', name: '社区计算器', blurb: '快速计算' },
              createdAt: 1700000000000,
              reviewedAt: approved ? 1700000005000 : 0,
            },
          ],
          publicPlugins: approved
            ? [
                {
                  pluginId: 'community-calc',
                  name: '社区计算器',
                  blurb: '快速计算',
                  authorName: 'DevA',
                  builtin: false,
                  takedown: null,
                  versions: [
                    {
                      versionHash: 'abcdef123456',
                      versionLabel: 'v1',
                      approvedBy: 'acc_admin',
                      approvedAt: 1700000005000,
                    },
                  ],
                },
              ]
            : [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/plugin-store/admin/public-submissions/psub_1/review')) {
      approved = true
      return new Response(JSON.stringify({ id: 'psub_1', status: 'approved' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }) as unknown as typeof fetch

  try {
    const view = render(<ShellSettingsPublicPlugins />)
    await waitFor(() => {
      assert.ok(view.container.querySelector('[data-public-submission-card="psub_1"]'))
    })
    assert.match(view.container.textContent ?? '', /社区计算器/)
    assert.match(view.container.textContent ?? '', /首发|首个公开版/)

    const approveBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('批准为公共插件'),
    )
    assert.ok(approveBtn)
    fireEvent.click(approveBtn)

    await waitFor(() => {
      assert.ok(calls.some((c) => c.url.includes('/public-submissions/psub_1/review') && c.method === 'POST'))
    })
    const reviewCall = calls.find((c) => c.url.includes('/public-submissions/psub_1/review'))
    assert.deepEqual(JSON.parse(reviewCall?.body ?? '{}'), { approve: true, promoteBuiltin: false })

    // 切换到「已上架公共插件」标签，可以看到刚刚批准的公共插件
    const publicTab = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已上架公共插件'),
    )
    assert.ok(publicTab)
    fireEvent.click(publicTab)
    await waitFor(() => {
      assert.ok(view.container.querySelector('[data-public-plugin-card="community-calc"]'))
    })

    // 点击「从 GitHub 导入」，提交 URL 与可选 SHA-256，POST /api/plugin-store/import-github（submitPublic: true）
    const ghToggleBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('从 GitHub 导入'),
    )
    assert.ok(ghToggleBtn)
    fireEvent.click(ghToggleBtn)

    const urlInput = view.container.querySelector('[data-testid="public-plugins-github-url"]') as HTMLInputElement | null
    const shaInput = view.container.querySelector('[data-testid="public-plugins-github-sha256"]') as HTMLInputElement | null
    const submitBtn = view.container.querySelector('[data-testid="public-plugins-github-submit"]') as HTMLButtonElement | null
    assert.ok(urlInput && shaInput && submitBtn)

    fireEvent.change(urlInput, {
      target: { value: 'https://github.com/alice/biu-demo/releases/download/v1.0.0/biu-demo.zip' },
    })
    fireEvent.change(shaInput, { target: { value: 'a'.repeat(64) } })
    fireEvent.click(submitBtn)

    await waitFor(() => {
      assert.ok(calls.some((c) => c.url.includes('/api/plugin-store/import-github') && c.method === 'POST'))
    })
    const ghCall = calls.find((c) => c.url.includes('/api/plugin-store/import-github'))
    assert.deepEqual(JSON.parse(ghCall?.body ?? '{}'), {
      url: 'https://github.com/alice/biu-demo/releases/download/v1.0.0/biu-demo.zip',
      sha256: 'a'.repeat(64),
      submitPublic: true,
      note: 'GitHub 导入：https://github.com/alice/biu-demo/releases/download/v1.0.0/biu-demo.zip',
    })
  } finally {
    globalThis.fetch = origFetch
  }
})
