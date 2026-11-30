import { test } from 'vitest'
import assert from 'node:assert/strict'
import { render } from '@testing-library/react'
import { pluginsChrome } from './chrome.tsx'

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
