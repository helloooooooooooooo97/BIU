import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { pluginsChrome } from './chrome.tsx'
import { PluginVersionsTabPanel } from './plugin-versions-tab.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('plugin actions come from the collection action schema', () => {
  assert.equal(pluginsChrome.Actions, undefined)
})

test('plugin title marks enabled or running rows so the row icon turns emphasis color', () => {
  const Title = pluginsChrome.Title
  assert.ok(Title)
  const off = render(<Title record={{ id: 'draft' }} label="草稿" />)
  assert.equal(off.container.querySelector('[data-plugin-enabled]'), null)
  const on = render(<Title record={{ id: 'demo', enabled: true }} label="画板" />)
  const mark = on.container.querySelector('[data-plugin-enabled]')
  assert.ok(mark)
  assert.match(mark?.textContent ?? '', /画板/)
  assert.equal(on.container.querySelector('[data-testid="plugin-enabled-dot"]'), null)
  const running = render(<Title record={{ id: 'html', running: true }} label="HTML" />)
  assert.ok(running.container.querySelector('[data-plugin-enabled]'))
  const detached = render(<Title record={{ id: 'old', detached: true }} label="旧插件" />)
  assert.match(detached.container.textContent ?? '', /独立快照/)
  const taken = render(<Title record={{ id: 'bad', takedown: true }} label="违规插件" />)
  assert.match(taken.container.textContent ?? '', /已下架/)
  const pub = render(<Title record={{ id: 'pub', publicPlugin: true }} label="社区插件" />)
  assert.match(pub.container.textContent ?? '', /公共/)
})

test('plugin version cell renders version label, update badge, detached badge, and takedown badge', () => {
  const VersionCell = pluginsChrome.cells?.codeVersion
  assert.ok(VersionCell)

  const up = render(
    <VersionCell
      field="codeVersion"
      spec={{ type: 'string', label: '代码版本' }}
      value="111111111111"
      fallback=""
      record={{
        id: 'demo',
        codeVersion: '111111111111',
        versionLabel: 'v1',
        latestVersion: '222222222222',
        latestVersionLabel: 'v2',
      }}
    />,
  )
  assert.match(up.container.textContent ?? '', /v1 · 新版 v2/)

  const det = render(
    <VersionCell
      field="codeVersion"
      spec={{ type: 'string', label: '代码版本' }}
      value="111111111111"
      fallback=""
      record={{
        id: 'demo',
        codeVersion: '111111111111',
        versionLabel: 'v1',
        detached: true,
      }}
    />,
  )
  assert.match(det.container.textContent ?? '', /v1 · 独立快照/)

  const td = render(
    <VersionCell
      field="codeVersion"
      spec={{ type: 'string', label: '代码版本' }}
      value="111111111111"
      fallback=""
      record={{
        id: 'demo',
        codeVersion: '111111111111',
        takedown: true,
      }}
    />,
  )
  assert.match(td.container.textContent ?? '', /已合规下架/)
})

test('plugin EmptyActions shows uninstalled hint for uninstalled builtin and custom plugins', () => {
  const EmptyActions = pluginsChrome.EmptyActions
  assert.ok(EmptyActions)

  const builtinRow = render(<EmptyActions record={{ id: 'page-browser', builtin: true, installed: false }} place="row" />)
  assert.equal(builtinRow.container.querySelector('[data-testid="plugin-uninstalled-hint"]')?.textContent, '未安装（需超管安装）')

  const customRow = render(<EmptyActions record={{ id: 'custom-draft', builtin: false, installed: false }} place="row" />)
  assert.equal(customRow.container.querySelector('[data-testid="plugin-uninstalled-hint"]')?.textContent, '未安装')

  const installedRow = render(<EmptyActions record={{ id: 'page-toc', builtin: true, installed: true }} place="row" />)
  assert.equal(installedRow.container.textContent, '')
})

test('pluginsChrome.detailTabs declares the top-level versions tab', () => {
  const tabs = pluginsChrome.detailTabs
  assert.ok(Array.isArray(tabs) && tabs.length === 1)
  const versionsTab = tabs[0]!
  assert.equal(versionsTab.id, 'versions')
  assert.equal(versionsTab.kind, 'custom')
  assert.ok(versionsTab.Icon)
  assert.equal(versionsTab.Panel, PluginVersionsTabPanel)
  const label = typeof versionsTab.label === 'function' ? versionsTab.label({ id: 'demo' }) : versionsTab.label
  assert.equal(label, '版本记录')
  assert.equal(versionsTab.when?.({ id: 'demo' }), true)
  assert.equal(versionsTab.when?.({ id: '  ' }), false)
  assert.equal(versionsTab.when?.({ id: '' }), false)
})

test('PluginVersionsTabPanel waits until active, fetches versions, and renders releases, snapshots, and actions', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
    if (url.endsWith('/api/plugin-store/demo-plugin/install-version') && init?.method === 'POST') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(
      JSON.stringify({
        pluginId: 'demo-plugin',
        latestVersion: '222222222222',
        latestLabel: 'v2',
        installedVersion: '111111111111',
        installedLabel: 'v1',
        detached: false,
        canManageSource: true,
        isSuperAdmin: true,
        takedown: null,
        releases: [
          {
            seq: 2,
            label: 'v2',
            codeHash: '222222222222',
            createdAt: 1_700_000_200_000,
            hasWeb: true,
            hasHost: false,
            bytes: 4096,
            name: 'Demo',
            blurb: 'Demo plugin',
            submissionStatus: 'pending',
          },
          {
            seq: 1,
            label: 'v1',
            codeHash: '111111111111',
            createdAt: 1_700_000_100_000,
            hasWeb: true,
            hasHost: false,
            bytes: 2048,
            name: 'Demo',
            blurb: 'Demo plugin',
            submissionStatus: 'rejected',
            reviewNote: '缺少图标',
          },
        ],
        sources: [
          {
            seq: 3,
            label: 's3',
            sourceHash: 'abcdef1234567890',
            createdAt: 1_700_000_300_000,
            fileCount: 5,
            bytes: 8192,
            files: ['index.ts'],
            note: '修复渲染',
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })

  const { container, rerender } = render(
    <PluginVersionsTabPanel record={{ id: 'demo-plugin', builtin: false }} active={false} />,
  )
  assert.equal(fetchSpy.mock.calls.length, 0)

  rerender(<PluginVersionsTabPanel record={{ id: 'demo-plugin', builtin: false }} active={true} />)

  await waitFor(() => {
    assert.ok(container.querySelector('[data-plugin-release="v2"]'))
  })
  assert.equal(fetchSpy.mock.calls.length, 1)
  assert.match(String(fetchSpy.mock.calls[0]?.[0] ?? ''), /\/api\/plugin-store\/demo-plugin\/versions$/)

  const relV2 = container.querySelector('[data-plugin-release="v2"]')!
  assert.match(relV2.textContent ?? '', /v2/)
  assert.match(relV2.textContent ?? '', /最新/)
  assert.match(relV2.textContent ?? '', /审核中/)
  assert.match(relV2.textContent ?? '', /安装此版/)
  assert.match(relV2.textContent ?? '', /下载/)
  assert.match(relV2.textContent ?? '', /更新投稿/)

  const relV1 = container.querySelector('[data-plugin-release="v1"]')!
  assert.match(relV1.textContent ?? '', /当前锁定/)
  assert.match(relV1.textContent ?? '', /已驳回/)
  assert.match(relV1.textContent ?? '', /驳回原因：缺少图标/)

  const srcS3 = container.querySelector('[data-plugin-source="s3"]')!
  assert.match(srcS3.textContent ?? '', /abcdef1234/)
  assert.match(srcS3.textContent ?? '', /修复渲染/)
  assert.match(srcS3.textContent ?? '', /5 个文件/)
  assert.match(srcS3.textContent ?? '', /回溯源码/)
  assert.match(srcS3.textContent ?? '', /回溯并打包/)

  assert.match(container.textContent ?? '', /上传 \.zip/)
  assert.match(container.textContent ?? '', /合规强制下架/)

  const installBtn = Array.from(relV2.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes('安装此版'),
  )
  assert.ok(installBtn)
  fireEvent.click(installBtn)

  await waitFor(() => {
    const postCall = fetchSpy.mock.calls.find((call) =>
      String(call[0]).includes('/api/plugin-store/demo-plugin/install-version'),
    )
    assert.ok(postCall)
  })
})

test('PluginVersionsTabPanel displays takedown and detached banners when present', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      JSON.stringify({
        pluginId: 'flagged-plugin',
        latestVersion: null,
        latestLabel: null,
        installedVersion: 'aaaaaaaaaaaa',
        installedLabel: 'v1',
        detached: true,
        canManageSource: false,
        isSuperAdmin: true,
        takedown: {
          active: true,
          reason: '存在安全风险',
          by: 'admin',
          at: 1_700_000_000_000,
        },
        releases: [],
        sources: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  )

  const { container } = render(
    <PluginVersionsTabPanel record={{ id: 'flagged-plugin' }} active={true} />,
  )

  await waitFor(() => {
    assert.ok(container.querySelector('[data-testid="plugin-versions-takedown-banner"]'))
  })
  assert.match(
    container.querySelector('[data-testid="plugin-versions-takedown-banner"]')?.textContent ?? '',
    /存在安全风险/,
  )
  assert.match(
    container.querySelector('[data-testid="plugin-versions-takedown-banner"]')?.textContent ?? '',
    /解除合规下架/,
  )
  assert.ok(container.querySelector('[data-testid="plugin-versions-detached-banner"]'))
  assert.match(
    container.querySelector('[data-testid="plugin-versions-detached-banner"]')?.textContent ?? '',
    /移除我的副本/,
  )
})

test('PluginVersionCell popover still fetches and renders versions cleanly via shared panel', async () => {
  const VersionCell = pluginsChrome.cells?.codeVersion
  assert.ok(VersionCell)
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      JSON.stringify({
        pluginId: 'demo',
        latestVersion: '111111111111',
        latestLabel: 'v1',
        installedVersion: '111111111111',
        installedLabel: 'v1',
        detached: false,
        canManageSource: false,
        isSuperAdmin: false,
        takedown: null,
        releases: [
          {
            seq: 1,
            label: 'v1',
            codeHash: '111111111111',
            createdAt: 1_700_000_100_000,
            hasWeb: true,
            hasHost: false,
            bytes: 1024,
            name: 'Demo',
            blurb: 'Demo',
          },
        ],
        sources: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  )

  const { container } = render(
    <VersionCell
      field="codeVersion"
      spec={{ type: 'string', label: '代码版本' }}
      value="111111111111"
      fallback=""
      record={{ id: 'demo', codeVersion: '111111111111', versionLabel: 'v1' }}
    />,
  )
  const trigger = container.querySelector('[data-plugin-version-trigger]') as HTMLButtonElement | null
  assert.ok(trigger)
  fireEvent.click(trigger)

  await waitFor(() => {
    const releaseEl = document.body.querySelector('[data-plugin-release="v1"]')
    assert.ok(releaseEl)
  })
})
