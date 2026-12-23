/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context, Service } from 'cordis'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import type { CollectionChrome, CollectionViewType, DatabaseUi, FsDetailTools, FsRecordContentView } from '@biu/type-file-system/ui'
import { afterEach, test, vi } from 'vitest'
import * as coreSkillsUi from './index.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

class FakeDatabaseUi extends Service implements DatabaseUi {
  decorated: Array<{ path: string; chrome: CollectionChrome }> = []
  registeredViews: Array<{ path: string; view: CollectionViewType }> = []
  constructor(ctx: Context) {
    super(ctx, 'databaseUi')
  }
  decorate(path: string, chrome: CollectionChrome) {
    this.decorated.push({ path, chrome })
    return {
      dispose: () => {
        this.decorated = this.decorated.filter((entry) => entry.chrome !== chrome)
      },
    }
  }
  registerView(path: string, view: CollectionViewType) {
    this.registeredViews.push({ path, view })
    return {
      dispose: () => {
        this.registeredViews = this.registeredViews.filter((entry) => entry.view !== view)
      },
    }
  }
  registerRowView() {
    return { dispose() {} }
  }
  registerContentView(_path: string, _view: FsRecordContentView) {
    return { dispose() {} }
  }
  registerDetailTools(_path: string, _tools: FsDetailTools) {
    return { dispose() {} }
  }
  chrome() {
    return {}
  }
  views() {
    return []
  }
  rowViews() {
    return []
  }
  contentViews() {
    return []
  }
  detailTools() {
    return {}
  }
  subscribe() {
    return () => undefined
  }
}

test('skills plugin registers /skills warehouse view and chrome without overriding Content', async () => {
  const ctx = new Context()
  const ui = new FakeDatabaseUi(ctx)
  await ctx.plugin(coreSkillsUi)

  assert.equal(ui.decorated.length, 1)
  assert.equal(ui.decorated[0].path, '/skills')
  assert.equal(ui.decorated[0].chrome, coreSkillsUi.skillsChrome)
  assert.equal(coreSkillsUi.skillsChrome.Content, undefined)
  assert.equal(coreSkillsUi.skillsChrome.cells?.fileList, coreSkillsUi.SkillFilesCell)

  assert.equal(ui.registeredViews.length, 1)
  assert.equal(ui.registeredViews[0].path, '/skills')
  assert.equal(ui.registeredViews[0].view.id, 'skill-library')
  assert.equal(ui.registeredViews[0].view.label, '仓库')
  assert.equal(ui.registeredViews[0].view.plugin, 'skills')
})

test('warehouse view renders skill cards, opens on click, and imports a directory via /api/skills/import', async () => {
  const ctx = new Context()
  const ui = new FakeDatabaseUi(ctx)
  await ctx.plugin(coreSkillsUi)
  const View = ui.registeredViews[0].view.View

  const opened: string[] = []
  const fsdbChanges: Event[] = []
  const onChange = (e: Event) => fsdbChanges.push(e)
  window.addEventListener('fsdb:change', onChange)

  const posted: Array<{ url: string; body: { files: Array<{ path: string; content: string }> } }> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    posted.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')) as { files: Array<{ path: string; content: string }> },
    })
    return new Response(JSON.stringify({ ok: true, id: 'demo-skill' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  try {
    const view = render(
      createElement(View, {
        path: '/skills',
        rows: [
          {
            id: 'skill-a',
            title: '代码审查',
            emoji: '🔍',
            enabled: true,
            description: '检查代码质量',
            fileList: 'SKILL.md\nscripts/lint.sh',
            tags: ['dev', 'qa'],
          },
        ],
        schema: { fields: { ...REQUIRED_RECORD_FIELDS } },
        onOpen: (row) => opened.push(String(row.id)),
      }),
    )

    const grid = screen.getByTestId('skills-library')
    assert.ok(grid)
    fireEvent.click(screen.getByText(/代码审查/))
    assert.deepEqual(opened, ['skill-a'])

    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement
    assert.ok(fileInput)
    const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => undefined)
    fireEvent.click(screen.getByRole('button', { name: '导入 Skill' }))
    assert.equal(clickSpy.mock.calls.length, 1)
    assert.equal(fileInput.hasAttribute('webkitdirectory'), true)

    const mockFile = {
      name: 'SKILL.md',
      webkitRelativePath: 'demo-skill/SKILL.md',
      text: async () => '# Demo Skill',
    } as unknown as File
    fireEvent.change(fileInput, { target: { files: [mockFile] } })

    await waitFor(() => {
      assert.equal(posted.length, 1)
    })
    assert.equal(posted[0].url, '/api/skills/import')
    assert.deepEqual(posted[0].body.files, [{ path: 'demo-skill/SKILL.md', content: '# Demo Skill' }])
    assert.ok(screen.getByText('已导入 demo-skill'))
    assert.equal(fsdbChanges.length, 1)
  } finally {
    window.removeEventListener('fsdb:change', onChange)
  }
})

test('SkillFilesCell renders read-only /api/skills/file download links and hides when empty', () => {
  const empty = render(
    createElement(coreSkillsUi.SkillFilesCell, {
      field: 'fileList',
      spec: { type: 'string' },
      value: '   \n  ',
      record: { id: 'my-skill' },
      fallback: '',
    }),
  )
  assert.equal(empty.container.innerHTML, '')
  empty.unmount()

  const view = render(
    createElement(coreSkillsUi.SkillFilesCell, {
      field: 'fileList',
      spec: { type: 'string' },
      value: 'SKILL.md\nscripts/run.sh',
      record: { id: 'my skill' },
      fallback: '',
    }),
  )
  const hrefs = new Set(Array.from(view.container.querySelectorAll('a')).map((a) => a.getAttribute('href')))
  assert.deepEqual(
    hrefs,
    new Set([
      '/api/skills/file?id=my%20skill&path=SKILL.md',
      '/api/skills/file?id=my%20skill&path=scripts%2Frun.sh',
    ]),
  )
})

test('SkillActivationAction hides enable/disable buttons and shield for builtin skills and renders them for normal skills', () => {
  const builtinView = render(
    createElement(coreSkillsUi.SkillActivationAction, {
      action: { id: 'disable', label: '停用' },
      record: { id: 'biu-orchestrate', builtin: true, enabled: true, activationScope: '全部代理' },
      busy: false,
      run: () => undefined,
      renderDefault: () => createElement('button', { type: 'button', 'data-testid': 'default-btn' }, '停用'),
    }),
  )
  assert.equal(builtinView.container.innerHTML, '')
  builtinView.unmount()

  const normalView = render(
    createElement(coreSkillsUi.SkillActivationAction, {
      action: { id: 'disable', label: '停用' },
      record: { id: 'custom-skill', builtin: false, enabled: true, activationScope: '全部代理' },
      busy: false,
      run: () => undefined,
      renderDefault: () => createElement('button', { type: 'button', 'data-testid': 'default-btn' }, '停用'),
    }),
  )
  assert.ok(normalView.container.querySelector('[data-testid="default-btn"]'))
  assert.ok(normalView.container.querySelector('[data-testid="activation-batch-shield-skill-custom-skill"]'))
})

test('SkillActivationCell renders static read-only pill for builtin skills', () => {
  const builtinCell = render(
    createElement(coreSkillsUi.SkillActivationCell, {
      field: 'activationScope',
      spec: { type: 'string' },
      value: '全部代理',
      record: { id: 'biu-orchestrate', builtin: true, enabled: true },
      fallback: '',
    }),
  )
  assert.equal(builtinCell.container.querySelector('button'), null)
  assert.ok(builtinCell.container.querySelector('.biu-act-pill.is-readonly'))
})
