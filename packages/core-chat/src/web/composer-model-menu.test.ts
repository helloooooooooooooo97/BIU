/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, test, vi } from 'vitest'
import { CONFIG_CONTRACTS, SESSION_CONTRACTS } from '@biu/types/api-contracts'
import { onAppEvent, type OpenTerminalTabEventDetail } from '@biu/web-client/app-events'
import { inferModelCapabilities, type ModelModeValues } from '../shared/model-catalog.ts'
import { modelKnobs } from './model-mode.tsx'
import { ComposerModelMenu, type ComposerModelOption } from './composer-model-menu.tsx'
import { nextApprovalMode, resetComposerAcpCache, useComposerAcp } from './use-composer-acp.ts'

const { callApiResultMock } = vi.hoisted(() => ({
  callApiResultMock: vi.fn(),
}))

vi.mock('@biu/web-client/typed-api', () => ({
  callApiResult: callApiResultMock,
}))

afterEach(() => {
  cleanup()
  resetComposerAcpCache()
  callApiResultMock.mockReset()
  vi.useRealTimers()
})

test('modelKnobs derives localized toggle and choice controls from model capabilities', () => {
  const deepseekCaps = inferModelCapabilities('deepseek-v4', 'deepseek')
  assert.deepEqual(
    modelKnobs(deepseekCaps).map((k) => ({ id: k.id, kind: k.kind, label: k.label })),
    [
      { id: 'thinking', kind: 'toggle', label: '思考' },
      { id: 'effort', kind: 'choice', label: '力度' },
    ],
  )

  const gpt5Caps = inferModelCapabilities('gpt-5', 'openai')
  const gpt5Labels = modelKnobs(gpt5Caps).map((k) => k.label)
  assert.ok(gpt5Labels.includes('快'))
  assert.ok(gpt5Labels.includes('力度'))
  assert.ok(gpt5Labels.includes('上下文'))
})

test('ComposerModelMenu renders catalog knobs, toggles modes, searches portaled flyout, and triggers add-models', () => {
  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
    { id: 'anthropic:claude-opus-4-6', label: 'Claude Opus 4.6', provider: 'anthropic', endpointId: 'anthropic', model: 'claude-opus-4-6' },
  ]
  const modePatches: Array<Partial<ModelModeValues>> = []
  const selected: string[] = []
  let addClicks = 0

  render(
    createElement(ComposerModelMenu, {
      models,
      current: models[0],
      endpointLabels: { deepseek: 'DeepSeek', anthropic: 'Claude' },
      mode: { thinking: 'enabled', speed: 'slow', effort: 'high', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      onSelect: (option) => selected.push(option.id),
      onMode: (patch) => modePatches.push(patch),
      onAddModels: () => {
        addClicks += 1
      },
    }),
  )

  // Toggle knobs come from catalog capabilities, not hardcoded "Fast"
  const thinkingBtn = screen.getByTestId('thinking-toggle')
  assert.equal(thinkingBtn.getAttribute('aria-checked'), 'true')
  assert.ok(thinkingBtn.querySelector('.composer-model-switch.is-on'))
  assert.equal(screen.queryByText('Fast'), null)
  fireEvent.click(thinkingBtn)
  assert.deepEqual(modePatches, [{ thinking: 'disabled' }])

  // Open model flyout: portaled into document.body with z-index 260
  fireEvent.click(screen.getByRole('button', { name: /模型/ }))
  const flyout = document.body.querySelector('.composer-model-flyout') as HTMLElement | null
  assert.ok(flyout)
  assert.equal(flyout.style.zIndex, '260')

  // Search filters models and selecting calls onSelect
  const search = screen.getByPlaceholderText('搜索模型')
  fireEvent.change(search, { target: { value: 'opus' } })
  assert.equal(screen.queryByRole('option', { name: /DeepSeek V4/ }), null)
  fireEvent.click(screen.getByRole('option', { name: /Claude Opus 4\.6/ }))
  assert.deepEqual(selected, ['anthropic:claude-opus-4-6'])

  // Add models action button
  fireEvent.click(screen.getByTestId('open-model-config'))
  assert.equal(addClicks, 1)
})

test('ComposerModelMenu supports T3-style Local CLI switching, install hints, sub-models, and approval toggle', () => {
  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
  ]
  const presets = [
    {
      id: 'gemini',
      label: 'Gemini CLI',
      shortLabel: 'Gemini',
      command: 'npx',
      args: ['-y', '@google/gemini-cli', '--acp'],
      commandLine: 'npx -y @google/gemini-cli --acp',
      note: 'Google Gemini CLI',
      available: true,
      installedNative: false,
      viaNpx: true,
      installCommand: 'npm i -g @google/gemini-cli',
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      shortLabel: 'Codex',
      command: 'npx',
      args: ['-y', '@zed-industries/codex-acp'],
      commandLine: 'npx -y @zed-industries/codex-acp',
      note: 'OpenAI Codex CLI',
      available: true,
      installedNative: true,
      viaNpx: true,
    },
    {
      id: 'cursor',
      label: 'Cursor CLI',
      shortLabel: 'Cursor',
      command: 'cursor-agent',
      args: ['acp'],
      commandLine: 'cursor-agent acp',
      note: 'Cursor Agent CLI',
      available: false,
      installedNative: false,
      viaNpx: false,
      installCommand: 'curl https://cursor.com/install -fsS | bash',
    },
    {
      id: 'agy',
      label: 'Antigravity CLI',
      shortLabel: 'Antigravity',
      command: 'agy',
      args: ['acp'],
      commandLine: 'agy acp',
      note: 'Google Antigravity CLI',
      available: true,
      installedNative: true,
      viaNpx: false,
      installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    },
  ]
  const selectedAcp: string[] = []
  const selectedSubModels: string[] = []
  let approvalToggles = 0

  // 1) 原生模式下：可直接通过「本地 CLI」行选择 Gemini/Codex，点未安装的 Cursor 弹出安装引导
  const { rerender } = render(
    createElement(ComposerModelMenu, {
      models,
      current: models[0]!,
      endpointLabels: { deepseek: 'DeepSeek' },
      mode: { thinking: 'disabled', speed: 'slow', effort: 'max', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      acpSupported: true,
      acpPresets: presets,
      activeAcp: null,
      onSelect: () => undefined,
      onMode: () => undefined,
      onAddModels: () => undefined,
      onSelectAcp: (preset) => selectedAcp.push(preset.id),
    }),
  )

  fireEvent.click(screen.getByTestId('composer-acp-row'))
  assert.ok(screen.getByTestId('composer-acp-option-gemini').querySelector('svg[data-acp-icon="gemini"]'))
  assert.ok(screen.getByTestId('composer-acp-option-codex').querySelector('svg[data-acp-icon="codex"]'))
  assert.ok(screen.getByTestId('composer-acp-option-cursor').querySelector('svg[data-acp-icon="cursor"]'))
  assert.ok(screen.getByTestId('composer-acp-option-agy').querySelector('svg[data-acp-icon="agy"]'))
  assert.match(document.body.textContent ?? '', /新代理默认沿用当前 CLI 和模型/)

  // 列表按「已就绪」优先排序（codex、agy 在前，未原生安装的 gemini、cursor 在后），且不暴露技术词 npx 作为状态标签
  const acpOptionIds = Array.from(document.body.querySelectorAll('[data-testid^="composer-acp-option-"]'))
    .map((el) => el.getAttribute('data-testid'))
    .filter((id): id is string => Boolean(id && id !== 'composer-acp-option-native'))
  assert.deepEqual(acpOptionIds, [
    'composer-acp-option-codex',
    'composer-acp-option-agy',
    'composer-acp-option-gemini',
    'composer-acp-option-cursor',
  ])
  assert.match(screen.getByTestId('composer-acp-option-codex').textContent ?? '', /已就绪/)
  assert.match(screen.getByTestId('composer-acp-option-gemini').textContent ?? '', /未安装/)
  assert.doesNotMatch(screen.getByTestId('composer-acp-option-gemini').textContent ?? '', /\bnpx\b/)
  assert.ok(screen.getByTestId('composer-acp-option-gemini').classList.contains('is-uninstalled'))

  // 点未安装的 Cursor：展示一键安装引导 +「仍尝试使用」而不直接切换
  fireEvent.click(screen.getByTestId('composer-acp-option-cursor'))
  assert.equal(selectedAcp.length, 0)
  assert.match(screen.getByTestId('composer-acp-install-hint').textContent ?? '', /cursor\.com\/install/)
  assert.match(screen.getByTestId('composer-acp-use-anyway').textContent ?? '', /仍尝试使用/)

  // 点仅支持 npx 兜底而未原生安装的 Gemini：统一展示安装引导，但次要按钮明确为「通过 npx 临时运行」
  fireEvent.click(screen.getByTestId('composer-acp-option-gemini'))
  assert.equal(selectedAcp.length, 0)
  assert.match(screen.getByTestId('composer-acp-install-hint').textContent ?? '', /@google\/gemini-cli/)
  assert.match(screen.getByTestId('composer-acp-use-anyway').textContent ?? '', /通过 npx 临时运行/)
  fireEvent.click(screen.getByTestId('composer-acp-use-anyway'))
  assert.deepEqual(selectedAcp, ['gemini'])

  // 点本机已就绪的 Antigravity CLI：直接选中
  fireEvent.click(screen.getByTestId('composer-acp-option-agy'))
  assert.deepEqual(selectedAcp, ['gemini', 'agy'])

  // 2) ACP 模式下：即使模型列表还在加载中，「子模型」入口也常驻可见
  rerender(
    createElement(ComposerModelMenu, {
      models,
      current: models[0]!,
      endpointLabels: { deepseek: 'DeepSeek' },
      mode: { thinking: 'disabled', speed: 'slow', effort: 'max', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      acpSupported: true,
      acpPresets: presets,
      activeAcp: { preset: 'agy', command: 'agy', args: ['acp'] },
      acpModels: null,
      acpModelsLoading: true,
      approvalMode: 'auto',
      onSelect: () => undefined,
      onMode: () => undefined,
      onAddModels: () => undefined,
      onSelectAcp: (preset) => selectedAcp.push(preset.id),
      onSelectAcpModel: (modelId) => selectedSubModels.push(modelId),
      onToggleApprovalMode: () => {
        approvalToggles += 1
      },
    }),
  )
  fireEvent.click(screen.getByTestId('composer-acp-submodel-row'))
  assert.ok(screen.getByTestId('composer-acp-models-loading'))

  // 3) ACP 模式下：同为 npx 启动的预设不会互相误高亮，且子模型超过 6 个时展示搜索框
  const manyModels = Array.from({ length: 8 }, (_, idx) => ({
    modelId: idx === 0 ? 'gemini-2.5-pro' : idx === 1 ? 'gemini-2.5-flash' : `model-${idx}`,
    name: idx === 0 ? 'Gemini 2.5 Pro' : idx === 1 ? 'Gemini 2.5 Flash' : `Model ${idx}`,
  }))
  rerender(
    createElement(ComposerModelMenu, {
      models,
      current: models[0]!,
      endpointLabels: { deepseek: 'DeepSeek' },
      mode: { thinking: 'disabled', speed: 'slow', effort: 'max', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      acpSupported: true,
      acpPresets: presets,
      activeAcp: { preset: 'gemini', command: 'npx', args: ['-y', '@google/gemini-cli', '--acp'], model: 'gemini-2.5-flash' },
      acpModels: {
        currentModelId: 'gemini-2.5-flash',
        availableModels: manyModels,
      },
      approvalMode: 'auto',
      onSelect: () => undefined,
      onMode: () => undefined,
      onAddModels: () => undefined,
      onSelectAcp: (preset) => selectedAcp.push(preset.id),
      onSelectAcpModel: (modelId) => selectedSubModels.push(modelId),
      onToggleApprovalMode: () => {
        approvalToggles += 1
      },
    }),
  )

  fireEvent.click(screen.getByTestId('acp-approval-toggle'))
  assert.equal(approvalToggles, 1)

  const subSearch = screen.getByPlaceholderText('搜索子模型')
  fireEvent.change(subSearch, { target: { value: 'pro' } })
  assert.equal(screen.queryByTestId('composer-acp-submodel-gemini-2.5-flash'), null)
  fireEvent.click(screen.getByTestId('composer-acp-submodel-gemini-2.5-pro'))
  assert.deepEqual(selectedSubModels, ['gemini-2.5-pro'])

  fireEvent.click(screen.getByTestId('composer-acp-row'))
  assert.equal(screen.getByTestId('composer-acp-option-gemini').getAttribute('aria-selected'), 'true')
  assert.equal(screen.getByTestId('composer-acp-option-codex').getAttribute('aria-selected'), 'false')
  assert.equal(screen.getByTestId('composer-acp-option-agy').getAttribute('aria-selected'), 'false')

  // 4) 当 CLI 上报动态 configOptions（如 Antigravity 的 model / thought_level / mode）时，直接展示所有调整项
  const pickedOpts: Array<[string, string]> = []
  rerender(
    createElement(ComposerModelMenu, {
      models,
      current: models[0]!,
      endpointLabels: { deepseek: 'DeepSeek' },
      mode: { thinking: 'disabled', speed: 'slow', effort: 'max', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      acpSupported: true,
      acpPresets: presets,
      activeAcp: {
        preset: 'agy',
        command: 'agy',
        args: ['acp'],
        configOptions: { model: 'gemini-4-neon', thought_level: 'high' },
      },
      acpModels: {
        availableModels: [],
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini Neon' },
              { value: 'gemini-helium', name: 'Gemini Helium' },
            ],
          },
          {
            id: 'thought_level',
            name: 'Thinking Level',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
          },
        ],
      },
      approvalMode: 'auto',
      onSelect: () => undefined,
      onMode: () => undefined,
      onAddModels: () => undefined,
      onSelectAcp: (preset) => selectedAcp.push(preset.id),
      onSelectAcpModel: (modelId) => selectedSubModels.push(modelId),
      onSelectAcpConfigOption: (cid, val) => pickedOpts.push([cid, val]),
      onToggleApprovalMode: () => undefined,
    }),
  )
  fireEvent.click(screen.getByTestId('composer-acp-opt-row-model'))
  fireEvent.click(screen.getByTestId('composer-acp-opt-model-gemini-helium'))
  fireEvent.click(screen.getByTestId('composer-acp-opt-row-thought_level'))
  fireEvent.click(screen.getByTestId('composer-acp-opt-thought_level-xhigh'))
  assert.deepEqual(pickedOpts, [
    ['model', 'gemini-helium'],
    ['thought_level', 'xhigh'],
  ])
})

test('useComposerAcp hydrates presets & catalogs synchronously from localStorage and revalidates only when stale', async () => {
  const agyAcp = {
    preset: 'agy',
    command: 'agy',
    args: ['acp'],
    configOptions: { model: 'gemini-4-neon', thought_level: 'high' },
  }
  const cacheKey = JSON.stringify({ command: 'agy', args: ['acp'] })
  const now = Date.now()
  window.localStorage.setItem(
    'biu:composer-acp-presets:v1',
    JSON.stringify({
      supported: true,
      fetchedAt: now,
      presets: [
        {
          id: 'agy',
          label: 'Antigravity CLI',
          shortLabel: 'Antigravity',
          command: 'agy',
          args: ['acp'],
          commandLine: 'agy acp',
          note: 'Google Antigravity CLI',
          available: true,
          installedNative: true,
          viaNpx: false,
        },
      ],
    }),
  )
  window.localStorage.setItem(
    'biu:composer-acp-models:v1',
    JSON.stringify({
      [cacheKey]: {
        updatedAt: now,
        catalog: {
          availableModels: [],
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
            },
            {
              id: 'thought_level',
              name: 'Thinking Level',
              category: 'thought_level',
              currentValue: 'high',
              options: [{ value: 'high', name: 'High' }],
            },
          ],
        },
      },
    }),
  )

  callApiResultMock.mockResolvedValue({ ok: true, status: 200, data: { supported: true, presets: [] } })

  const { result, rerender } = renderHook(
    ({ modelOpen }: { modelOpen: boolean }) =>
      useComposerAcp({
        agentId: 'agent-1',
        activeSession: {
          id: 'agent-1',
          runtime: 'acp',
          acp: agyAcp,
        } as never,
        approvalMode: 'auto',
        modelOpen,
        ensureSession: async () => 'agent-1',
      }),
    { initialProps: { modelOpen: false } },
  )

  // Frame 1 hydrated synchronously from localStorage with zero network calls
  assert.equal(result.current.acpSupported, true)
  assert.equal(result.current.acpPresets.length, 1)
  assert.equal(result.current.acpModelName, 'Gemini Neon · High')
  assert.equal(result.current.acpModels?.configOptions?.length, 2)
  assert.equal(callApiResultMock.mock.calls.length, 0)

  // Opening menu while cache is fresh (<30s) does not spam getAcpPresets
  rerender({ modelOpen: true })
  await Promise.resolve()
  assert.equal(callApiResultMock.mock.calls.length, 0)

  // Stale presets (>30s) trigger background revalidation on menu open
  resetComposerAcpCache()
  window.localStorage.setItem(
    'biu:composer-acp-presets:v1',
    JSON.stringify({
      supported: true,
      fetchedAt: now - 31_000,
      presets: [
        {
          id: 'agy',
          label: 'Antigravity CLI',
          command: 'agy',
          args: ['acp'],
          commandLine: 'agy acp',
          note: '',
          available: true,
        },
      ],
    }),
  )
  renderHook(() =>
    useComposerAcp({
      agentId: 'agent-1',
      activeSession: null,
      approvalMode: 'auto',
      modelOpen: false,
      ensureSession: async () => 'agent-1',
    }),
  )
  await waitFor(() => {
    assert.ok(callApiResultMock.mock.calls.some((call) => call[0] === CONFIG_CONTRACTS.getAcpPresets))
  })
  resetComposerAcpCache()
  assert.equal(window.localStorage.getItem('biu:composer-acp-presets:v1'), null)
  assert.equal(window.localStorage.getItem('biu:composer-acp-models:v1'), null)
})

test('useComposerAcp fetches inspector and models in parallel without double-fetching inspector and falls back acpModelName', async () => {
  let resolvePresets!: (val: unknown) => void
  let resolveInspector!: (val: unknown) => void
  let resolveModels!: (val: unknown) => void
  const callOrder: string[] = []

  callApiResultMock.mockImplementation((contract: unknown) => {
    if (contract === CONFIG_CONTRACTS.getAcpPresets) {
      callOrder.push('presets')
      return new Promise((resolve) => {
        resolvePresets = resolve
      })
    }
    if (contract === SESSION_CONTRACTS.inspector) {
      callOrder.push('inspector')
      return new Promise((resolve) => {
        resolveInspector = resolve
      })
    }
    if (contract === CONFIG_CONTRACTS.getAcpModels) {
      callOrder.push('models')
      return new Promise((resolve) => {
        resolveModels = resolve
      })
    }
    return Promise.resolve({ ok: false, status: 404 })
  })

  const { result } = renderHook(() =>
    useComposerAcp({
      agentId: 'agent-wf',
      activeSession: {
        id: 'agent-wf',
        runtime: 'acp',
        acp: {
          preset: 'agy',
          command: 'agy',
          args: ['acp'],
          configOptions: { model: 'gemini-4-neon' },
        },
      } as never,
      approvalMode: 'auto',
      modelOpen: false,
      ensureSession: async () => 'agent-wf',
    }),
  )

  // Before live probe arrives, agy immediately resolves readable name from built-in fallback catalog
  assert.equal(result.current.acpModelName, 'Gemini Neon · High')
  // Both inspector and getAcpModels start immediately in parallel before presets resolves
  assert.deepEqual(callOrder.sort(), ['inspector', 'models', 'presets'])

  resolvePresets({ ok: true, status: 200, data: { supported: true, presets: [] } })
  resolveInspector({ ok: true, status: 200, data: { acpModels: null } })
  resolveModels({
    ok: true,
    status: 200,
    data: {
      models: {
        availableModels: [],
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
          },
        ],
      },
    },
  })

  await waitFor(() => {
    assert.equal(result.current.acpModelName, 'Gemini Neon')
  })
  // Inspector must only have been called ONCE even after acpSupported flipped false -> true
  assert.equal(callOrder.filter((c) => c === 'inspector').length, 1)
  assert.equal(callOrder.filter((c) => c === 'models').length, 1)
  assert.ok(window.localStorage.getItem('biu:composer-acp-models:v1'))
})

test('useComposerAcp handles 403 from getAcpModels silently without retrying', async () => {
  callApiResultMock.mockImplementation((contract: unknown) => {
    if (contract === CONFIG_CONTRACTS.getAcpPresets) {
      return Promise.resolve({ ok: true, status: 200, data: { supported: false, presets: [] } })
    }
    if (contract === SESSION_CONTRACTS.inspector) {
      return Promise.resolve({ ok: true, status: 200, data: { acpModels: null } })
    }
    if (contract === CONFIG_CONTRACTS.getAcpModels) {
      return Promise.resolve({ ok: false, status: 403, error: 'forbidden' })
    }
    return Promise.resolve({ ok: false, status: 404 })
  })

  const { rerender } = renderHook(
    ({ modelOpen }: { modelOpen: boolean }) =>
      useComposerAcp({
        agentId: 'agent-cloud',
        activeSession: {
          id: 'agent-cloud',
          runtime: 'acp',
          acp: { preset: 'agy', command: 'agy', args: ['acp'] },
        } as never,
        approvalMode: 'auto',
        modelOpen,
        ensureSession: async () => 'agent-cloud',
      }),
    { initialProps: { modelOpen: false } },
  )

  await waitFor(() => {
    assert.equal(
      callApiResultMock.mock.calls.filter((c) => c[0] === CONFIG_CONTRACTS.getAcpModels).length,
      1,
    )
  })
  rerender({ modelOpen: true })
  await Promise.resolve()
  assert.equal(
    callApiResultMock.mock.calls.filter((c) => c[0] === CONFIG_CONTRACTS.getAcpModels).length,
    1,
  )
})

test('useComposerAcp switches configOptions instantaneously without locking out rapid follow-up clicks', async () => {
  window.localStorage.setItem(
    'biu:composer-acp-presets:v1',
    JSON.stringify({
      supported: true,
      fetchedAt: Date.now(),
      presets: [
        {
          id: 'agy',
          label: 'Antigravity CLI',
          shortLabel: 'Antigravity',
          command: 'agy',
          args: ['acp'],
          commandLine: 'agy acp',
          note: 'Antigravity',
          available: true,
          installedNative: true,
        },
      ],
    }),
  )
  window.localStorage.setItem(
    'biu:composer-acp-models:v1',
    JSON.stringify({
      [JSON.stringify({ command: 'agy', args: ['acp'] })]: {
        updatedAt: Date.now(),
        catalog: {
          availableModels: [],
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'gemini-neon',
              options: [
                { value: 'gemini-neon', name: 'Gemini Neon' },
                { value: 'gemini-helium', name: 'Gemini Helium' },
                { value: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              currentValue: 'high',
              options: [
                { value: 'high', name: 'High' },
                { value: 'low', name: 'Low' },
              ],
            },
          ],
        },
      },
    }),
  )

  const switchDeferreds: Array<() => void> = []
  const switchBodies: Array<Record<string, unknown>> = []
  const refreshSessions = vi.fn(async () => {})
  callApiResultMock.mockImplementation((contract: unknown, opts?: { body?: Record<string, unknown> }) => {
    if (contract === SESSION_CONTRACTS.switchEngine) {
      switchBodies.push(opts?.body ?? {})
      const body = opts?.body ?? {}
      return new Promise((resolve) => {
        switchDeferreds.push(() =>
          resolve({
            ok: true,
            status: 200,
            data: {
              ok: true,
              agentId: 'agent-fast-switch',
              agentState: {
                agentId: 'agent-fast-switch',
                revision: switchBodies.length,
                state: 'idle',
                engine: { kind: 'acp', acp: body.acp },
                updatedAt: Date.now(),
              },
              config: null,
            },
          }),
        )
      })
    }
    return Promise.resolve({ ok: true, status: 200, data: {} })
  })

  const { result } = renderHook(() =>
    useComposerAcp({
      agentId: 'agent-fast-switch',
      activeSession: {
        id: 'agent-fast-switch',
        runtime: 'acp',
        acp: { preset: 'agy', command: 'agy', args: ['acp'], configOptions: { model: 'gemini-neon', thought_level: 'high' } },
      } as never,
      approvalMode: 'auto',
      modelOpen: true,
      ensureSession: async () => 'agent-fast-switch',
      sessionView: { refreshSessions } as never,
    }),
  )

  assert.equal(result.current.acpModelName, 'Gemini Neon · High')

  // First click: immediately updates UI to Gemini Helium while POST /engine is still pending, without freezing acpBusy
  let p1!: Promise<boolean>
  let p2!: Promise<boolean>
  act(() => {
    p1 = result.current.selectAcpConfigOption('model', 'gemini-helium')
  })
  assert.equal(result.current.acpBusy, false)
  assert.equal(result.current.acpModelName, 'Gemini Helium · High')

  // Rapid second click BEFORE first request resolves: must NOT be blocked and must preserve merged configOptions
  act(() => {
    p2 = result.current.selectAcpConfigOption('model', 'orchestrator-neon')
  })
  assert.equal(result.current.acpModelName, 'Orchestrator (Neon) · High')

  // Engine switches are serialized so second POST /engine only fires after first resolves
  await waitFor(() => {
    assert.equal(switchBodies.length, 1)
  })
  assert.equal(switchBodies[0]!.kind, 'acp')
  assert.equal((switchBodies[0]!.acp as Record<string, Record<string, string>>).configOptions.model, 'gemini-helium')
  await act(async () => {
    switchDeferreds[0]!()
    await p1
  })
  // First (superseded) switch must not trigger premature refreshSessions
  assert.equal(refreshSessions.mock.calls.length, 0)
  await waitFor(() => {
    assert.equal(switchBodies.length, 2)
  })
  assert.equal((switchBodies[1]!.acp as Record<string, Record<string, string>>).configOptions.model, 'orchestrator-neon')

  await act(async () => {
    switchDeferreds[1]!()
    await p2
  })
  assert.equal(refreshSessions.mock.calls.length, 1)
  assert.equal(result.current.acpModelName, 'Orchestrator (Neon) · High')
})

test('useComposerAcp serves built-in preset fallback catalog when CLI does not report models, and upgrades when live probe succeeds', async () => {
  callApiResultMock.mockImplementation((contract: unknown) => {
    if (contract === CONFIG_CONTRACTS.getAcpPresets) {
      return Promise.resolve({ ok: true, status: 200, data: { supported: true, presets: [] } })
    }
    if (contract === SESSION_CONTRACTS.inspector) {
      return Promise.resolve({ ok: true, status: 200, data: { acpModels: null } })
    }
    if (contract === CONFIG_CONTRACTS.getAcpModels) {
      return Promise.resolve({ ok: true, status: 200, data: { ok: false, models: null } })
    }
    return Promise.resolve({ ok: false, status: 404 })
  })

  const { result } = renderHook(() =>
    useComposerAcp({
      agentId: 'agent-gemini-fallback',
      activeSession: {
        id: 'agent-gemini-fallback',
        runtime: 'acp',
        acp: { preset: 'gemini', command: 'gemini', args: ['--acp'] },
      } as never,
      approvalMode: 'auto',
      modelOpen: true,
      ensureSession: async () => 'agent-gemini-fallback',
    }),
  )

  // Immediately has built-in Gemini fallback models even before/after failed probe
  assert.ok((result.current.acpModels?.availableModels.length ?? 0) >= 3)
  assert.equal(result.current.acpModelName, 'Gemini 2.5 Pro')
  await waitFor(() => {
    assert.equal(result.current.acpModelsLoading, false)
  })
  assert.ok(result.current.acpModels?.availableModels.some((m) => m.modelId === 'gemini-2.5-flash'))
})

test('ComposerModelMenu shows BIU built-in agent option inside runtime flyout and switches back from ACP in 1 click', () => {
  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
  ]
  const presets = [
    {
      id: 'agy',
      label: 'Antigravity CLI',
      shortLabel: 'Antigravity',
      command: 'agy',
      args: ['acp'],
      commandLine: 'agy acp',
      note: 'Antigravity',
      available: true,
      installedNative: true,
    },
  ]
  let switchedNative = 0
  render(
    createElement(ComposerModelMenu, {
      models,
      current: models[0],
      endpointLabels: { deepseek: 'DeepSeek' },
      mode: { thinking: 'enabled', speed: 'slow', effort: 'high', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      acpSupported: true,
      acpPresets: presets,
      activeAcp: { preset: 'agy', command: 'agy', args: ['acp'] },
      onSelect: () => {},
      onMode: () => {},
      onAddModels: () => {},
      onSelectAcp: () => {},
      onSelectNative: () => {
        switchedNative += 1
      },
    }),
  )

  fireEvent.click(screen.getByTestId('composer-acp-row'))
  const nativeBtn = screen.getByTestId('composer-acp-option-native')
  assert.equal(nativeBtn.getAttribute('aria-selected'), 'false')
  assert.ok(nativeBtn.querySelector('[data-biu-official-avatar="brand-mark"]'))
  assert.match(nativeBtn.textContent ?? '', /BIU CLI/)
  // ACP 模式下已有「执行引擎 -> BIU CLI」，不再重复展示冗余的「API 模型 · 切换 API」行
  assert.equal(screen.queryByTestId('composer-api-model-row'), null)
  fireEvent.click(nativeBtn)
  assert.equal(switchedNative, 1)
})

test('composer model/runtime menu items right-align status tags and vertically center all elements', () => {
  const css = readFileSync(resolve(import.meta.dirname, './composer.css'), 'utf8')
  assert.match(css, /\.composer-model-item\s*\{[^}]*align-items:\s*center;/s)
  assert.match(css, /\.composer-model-item-main\s*\{[^}]*align-items:\s*center;[^}]*justify-content:\s*space-between;/s)
  assert.match(
    css,
    /\.composer-model-item-tag\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*margin-left:\s*auto;/s,
  )
})

test('ComposerModelMenu triggers terminal launch from primary menu, runtime flyout, and install card', () => {
  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
  ]
  const presets = [
    {
      id: 'agy',
      label: 'Antigravity CLI',
      shortLabel: 'Antigravity',
      command: 'agy',
      args: ['acp'],
      commandLine: 'agy acp',
      note: 'Antigravity',
      available: true,
      installedNative: true,
    },
    {
      id: 'opencode',
      label: 'OpenCode',
      shortLabel: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
      commandLine: 'opencode acp',
      note: 'OpenCode',
      available: false,
      installedNative: false,
      installCommand: 'curl -fsSL https://opencode.ai/install | bash',
    },
  ]
  const launched: Array<{ cliId?: string; mode: string; title?: string; cmd?: string }> = []
  let selectedCount = 0

  const { rerender } = render(
    createElement(ComposerModelMenu, {
      models,
      current: models[0]!,
      endpointLabels: { deepseek: 'DeepSeek' },
      mode: { thinking: 'enabled', speed: 'slow', effort: 'high', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      acpSupported: true,
      acpPresets: presets,
      activeAcp: { preset: 'agy', command: 'agy', args: ['acp'] },
      projectPath: '/Users/dev/demo',
      onSelect: () => {},
      onMode: () => {},
      onAddModels: () => {},
      onSelectAcp: () => {
        selectedCount += 1
      },
      onSelectNative: () => {},
      onOpenCliTerminal: (cliId, mode, title, cmd) => {
        launched.push({ cliId, mode, title, cmd })
      },
    }),
  )

  // 1) Primary menu no longer duplicates "在终端打开" (already on outer composer toolbar)
  assert.equal(screen.queryByTestId('composer-acp-open-terminal'), null)

  // 2) Flyout right-hand terminal button launches CLI without switching chat runtime
  fireEvent.click(screen.getByTestId('composer-acp-row'))
  fireEvent.click(screen.getByTestId('composer-acp-terminal-agy'))
  assert.equal(selectedCount, 0)
  assert.equal(launched.length, 1)
  assert.deepEqual(launched[0], { cliId: 'agy', mode: 'interactive', title: 'Antigravity CLI', cmd: undefined })

  // 3) Uninstalled CLI card has "在终端中安装" button running installCommand
  fireEvent.click(screen.getByTestId('composer-acp-option-opencode'))
  fireEvent.click(screen.getByTestId('composer-acp-install-terminal'))
  assert.equal(launched.length, 2)
  assert.deepEqual(launched[1], {
    cliId: 'opencode',
    mode: 'install',
    title: undefined,
    cmd: 'curl -fsSL https://opencode.ai/install | bash',
  })

  // 4) Native (non-ACP) mode also omits duplicate primary "在终端打开" row
  rerender(
    createElement(ComposerModelMenu, {
      models,
      current: models[0]!,
      endpointLabels: { deepseek: 'DeepSeek' },
      mode: { thinking: 'enabled', speed: 'slow', effort: 'high', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      acpSupported: true,
      acpPresets: presets,
      activeAcp: null,
      projectPath: '/Users/dev/demo',
      onSelect: () => {},
      onMode: () => {},
      onAddModels: () => {},
      onSelectAcp: () => {},
      onSelectNative: () => {},
      onOpenCliTerminal: (cliId, mode, title, cmd) => {
        launched.push({ cliId, mode, title, cmd })
      },
    }),
  )
  assert.equal(screen.queryByTestId('composer-acp-open-terminal'), null)
})

test('ComposerModelMenu launches `biu attach <agentId>` from BIU CLI [>_] button and falls back cleanly for invalid ids', () => {
  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
  ]
  const presets = [
    {
      id: 'agy',
      label: 'Antigravity CLI',
      shortLabel: 'Antigravity',
      command: 'agy',
      args: ['acp'],
      commandLine: 'agy acp',
      note: 'Antigravity',
      available: true,
      installedNative: true,
    },
  ]
  const launched: Array<{ cliId?: string; mode: string; title?: string; cmd?: string }> = []
  const props = (agentId: string | null) => ({
    models,
    current: models[0]!,
    endpointLabels: { deepseek: 'DeepSeek' },
    mode: { thinking: 'enabled' as const, speed: 'slow' as const, effort: 'high' as const, context: '200k' as const },
    capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
    acpSupported: true,
    acpPresets: presets,
    activeAcp: null,
    agentId,
    projectPath: '/Users/dev/demo',
    onSelect: () => {},
    onMode: () => {},
    onAddModels: () => {},
    onSelectAcp: () => {},
    onSelectNative: () => {},
    onOpenCliTerminal: (cliId: string | undefined, mode: string, title?: string, cmd?: string) => {
      launched.push({ cliId, mode, title, cmd })
    },
  })
  const { rerender } = render(createElement(ComposerModelMenu, props('agent-123')))

  // 执行引擎子菜单：BIU CLI 行带 [>_] 按钮，启动 `biu attach <agentId>`，且不切换运行时
  fireEvent.click(screen.getByTestId('composer-acp-row'))
  assert.match(screen.getByTestId('composer-acp-option-native').textContent ?? '', /BIU CLI/)
  assert.match(screen.getByTestId('composer-acp-option-native').textContent ?? '', /内置|Built-in/)
  fireEvent.click(screen.getByTestId('composer-acp-terminal-biu'))
  assert.deepEqual(launched[0], { cliId: 'biu', mode: 'interactive', title: 'BIU CLI', cmd: 'biu attach agent-123' })

  // 没有会话 ID 或 ID 含非法字符时回退为 `biu`
  rerender(createElement(ComposerModelMenu, props(null)))
  fireEvent.click(screen.getByTestId('composer-acp-terminal-biu'))
  assert.equal(launched[1]?.cmd, 'biu')
  rerender(createElement(ComposerModelMenu, props('a; rm -rf /')))
  fireEvent.click(screen.getByTestId('composer-acp-terminal-biu'))
  assert.equal(launched[2]?.cmd, 'biu')
})

test('ComposerModelMenu emits biu:open-terminal-tab with agentId for interactive ACP CLI but omits agentId for install', () => {
  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
  ]
  const presets = [
    {
      id: 'claude-code',
      label: 'Claude Code',
      shortLabel: 'Claude',
      command: 'claude',
      args: ['--acp'],
      commandLine: 'claude --acp',
      note: 'Claude Code CLI',
      available: true,
      installedNative: true,
    },
    {
      id: 'gemini',
      label: 'Gemini CLI',
      shortLabel: 'Gemini',
      command: 'gemini',
      args: ['--acp'],
      commandLine: 'gemini --acp',
      note: 'Gemini CLI',
      available: false,
      installedNative: false,
      installCommand: 'npm i -g @google/gemini-cli',
    },
  ]
  const events: Array<OpenTerminalTabEventDetail | undefined> = []
  const off = onAppEvent('biu:open-terminal-tab', (detail) => {
    events.push(detail)
  })

  try {
    render(
      createElement(ComposerModelMenu, {
        models,
        current: models[0]!,
        endpointLabels: { deepseek: 'DeepSeek' },
        mode: { thinking: 'enabled', speed: 'slow', effort: 'high', context: '200k' },
        capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
        acpSupported: true,
        acpPresets: presets,
        activeAcp: { preset: 'claude-code', command: 'claude', args: ['--acp'] },
        agentId: '  ag-42  ',
        projectPath: '/Users/dev/demo',
        onSelect: () => {},
        onMode: () => {},
        onAddModels: () => {},
        onSelectAcp: () => {},
        onSelectNative: () => {},
      }),
    )

    // Clicking [>_] on an installed ACP preset emits agentId for interactive resume
    fireEvent.click(screen.getByTestId('composer-acp-row'))
    fireEvent.click(screen.getByTestId('composer-acp-terminal-claude-code'))
    assert.deepEqual(events[0], {
      cliId: 'claude-code',
      mode: 'interactive',
      cwd: '/Users/dev/demo',
      title: 'Claude Code',
      initialCommand: undefined,
      agentId: 'ag-42',
    })

    // Clicking install in terminal must NOT pass agentId
    fireEvent.click(screen.getByTestId('composer-acp-option-gemini'))
    fireEvent.click(screen.getByTestId('composer-acp-install-terminal'))
    assert.deepEqual(events[1], {
      cliId: 'gemini',
      mode: 'install',
      cwd: '/Users/dev/demo',
      title: undefined,
      initialCommand: 'npm i -g @google/gemini-cli',
    })
    assert.equal('agentId' in (events[1] ?? {}), false)
  } finally {
    off()
  }
})

test('ComposerModelMenu uses agentTitle as interactive terminal tab title but keeps launcher label for install', () => {
  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
  ]
  const presets = [
    {
      id: 'claude-code',
      label: 'Claude Code',
      shortLabel: 'Claude',
      command: 'claude',
      args: ['--acp'],
      commandLine: 'claude --acp',
      note: 'Claude Code CLI',
      available: true,
      installedNative: true,
    },
    {
      id: 'gemini',
      label: 'Gemini CLI',
      shortLabel: 'Gemini',
      command: 'gemini',
      args: ['--acp'],
      commandLine: 'gemini --acp',
      note: 'Gemini CLI',
      available: false,
      installedNative: false,
      installCommand: 'npm i -g @google/gemini-cli',
    },
  ]
  const events: Array<OpenTerminalTabEventDetail | undefined> = []
  const off = onAppEvent('biu:open-terminal-tab', (detail) => {
    events.push(detail)
  })
  try {
    render(
      createElement(ComposerModelMenu, {
        models,
        current: models[0]!,
        endpointLabels: { deepseek: 'DeepSeek' },
        mode: { thinking: 'enabled', speed: 'slow', effort: 'high', context: '200k' },
        capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
        acpSupported: true,
        acpPresets: presets,
        activeAcp: { preset: 'claude-code', command: 'claude', args: ['--acp'] },
        agentId: 'ag-42',
        agentTitle: '  测试6  ',
        projectPath: '/Users/dev/demo',
        onSelect: () => {},
        onMode: () => {},
        onAddModels: () => {},
        onSelectAcp: () => {},
        onSelectNative: () => {},
      }),
    )
    fireEvent.click(screen.getByTestId('composer-acp-row'))
    fireEvent.click(screen.getByTestId('composer-acp-terminal-claude-code'))
    assert.equal(events[0]?.title, '测试6')
    assert.equal(events[0]?.agentId, 'ag-42')

    fireEvent.click(screen.getByTestId('composer-acp-option-gemini'))
    fireEvent.click(screen.getByTestId('composer-acp-install-terminal'))
    assert.equal(events[1]?.mode, 'install')
    assert.equal(events[1]?.title, undefined)
  } finally {
    off()
  }
})

test('ACP approval control distinguishes all 3 modes (hold / accept-edits / auto) and never swallows accept-edits', async () => {
  assert.equal(nextApprovalMode('hold'), 'accept-edits')
  assert.equal(nextApprovalMode('accept-edits'), 'auto')
  assert.equal(nextApprovalMode('auto'), 'hold')

  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
  ]
  const activeAcp = { preset: 'agy', command: 'agy', args: ['acp'] }

  // 1) Cycle mode (onToggleApprovalMode): distinct labels, aria-label, data-approval-mode, no binary switch role
  let cycleClicks = 0
  const { rerender } = render(
    createElement(ComposerModelMenu, {
      models,
      current: models[0]!,
      endpointLabels: { deepseek: 'DeepSeek' },
      mode: { thinking: 'disabled', speed: 'slow', effort: 'max', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      acpSupported: true,
      activeAcp,
      approvalMode: 'accept-edits',
      onSelect: () => undefined,
      onMode: () => undefined,
      onAddModels: () => undefined,
      onToggleApprovalMode: () => {
        cycleClicks += 1
      },
    }),
  )
  const acceptBtn = screen.getByTestId('acp-approval-toggle')
  assert.equal(acceptBtn.getAttribute('role'), null, '3-mode control must not masquerade as binary switch')
  assert.equal(acceptBtn.getAttribute('data-approval-mode'), 'accept-edits')
  assert.equal(acceptBtn.getAttribute('aria-label'), '工具审批：接受编辑')
  assert.match(acceptBtn.textContent ?? '', /接受编辑/)
  fireEvent.click(acceptBtn)
  assert.equal(cycleClicks, 1)

  for (const [mode, label] of [
    ['hold', '拦截'],
    ['auto', '自动'],
  ] as const) {
    rerender(
      createElement(ComposerModelMenu, {
        models,
        current: models[0]!,
        endpointLabels: { deepseek: 'DeepSeek' },
        mode: { thinking: 'disabled', speed: 'slow', effort: 'max', context: '200k' },
        capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
        acpSupported: true,
        activeAcp,
        approvalMode: mode,
        onSelect: () => undefined,
        onMode: () => undefined,
        onAddModels: () => undefined,
        onToggleApprovalMode: () => {
          cycleClicks += 1
        },
      }),
    )
    const btn = screen.getByTestId('acp-approval-toggle')
    assert.equal(btn.getAttribute('data-approval-mode'), mode)
    assert.equal(btn.getAttribute('aria-label'), `工具审批：${label}`)
    assert.match(btn.textContent ?? '', new RegExp(label))
  }

  // 2) Direct flyout selection (onSelectApprovalMode) exposes all 3 options with accurate aria-selected
  const pickedModes: string[] = []
  rerender(
    createElement(ComposerModelMenu, {
      models,
      current: models[0]!,
      endpointLabels: { deepseek: 'DeepSeek' },
      mode: { thinking: 'disabled', speed: 'slow', effort: 'max', context: '200k' },
      capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
      acpSupported: true,
      activeAcp,
      approvalMode: 'hold',
      onSelect: () => undefined,
      onMode: () => undefined,
      onAddModels: () => undefined,
      onSelectApprovalMode: (next) => pickedModes.push(next),
    }),
  )
  const pickerTrigger = screen.getByTestId('acp-approval-toggle')
  assert.equal(pickerTrigger.getAttribute('aria-haspopup'), 'listbox')
  fireEvent.click(pickerTrigger)
  assert.equal(screen.getByTestId('acp-approval-option-hold').getAttribute('aria-selected'), 'true')
  assert.equal(screen.getByTestId('acp-approval-option-accept-edits').getAttribute('aria-selected'), 'false')
  assert.equal(screen.getByTestId('acp-approval-option-auto').getAttribute('aria-selected'), 'false')
  fireEvent.click(screen.getByTestId('acp-approval-option-accept-edits'))
  assert.deepEqual(pickedModes, ['accept-edits'])

  // 3) useComposerAcp.toggleApprovalMode cycles hold -> accept-edits -> auto -> hold and preserves accept-edits response
  const postedModes: string[] = []
  const refreshApprovals = vi.fn(async () => undefined)
  callApiResultMock.mockImplementation(async (contract: unknown, opts?: { body?: { mode?: string } }) => {
    if (contract === SESSION_CONTRACTS.setApprovalMode) {
      const mode = opts?.body?.mode ?? 'auto'
      postedModes.push(mode)
      return { ok: true, status: 200, data: { mode } }
    }
    if (contract === CONFIG_CONTRACTS.getAcpPresets) {
      return { ok: true, status: 200, data: { supported: true, presets: [] } }
    }
    return { ok: true, status: 200, data: {} }
  })

  const { result, rerender: rerenderHook } = renderHook(
    ({ approvalMode }: { approvalMode: 'hold' | 'accept-edits' | 'auto' }) =>
      useComposerAcp({
        agentId: 'agent-approval',
        activeSession: { id: 'agent-approval', runtime: 'acp', acp: activeAcp } as never,
        approvalMode,
        modelOpen: false,
        ensureSession: async () => 'agent-approval',
        sessionView: { refreshApprovals } as never,
      }),
    { initialProps: { approvalMode: 'hold' as 'hold' | 'accept-edits' | 'auto' } },
  )

  await act(async () => {
    await result.current.toggleApprovalMode()
  })
  rerenderHook({ approvalMode: 'accept-edits' })
  await act(async () => {
    await result.current.toggleApprovalMode()
  })
  rerenderHook({ approvalMode: 'auto' })
  await act(async () => {
    await result.current.toggleApprovalMode()
  })

  assert.deepEqual(postedModes, ['accept-edits', 'auto', 'hold'])
  assert.equal(refreshApprovals.mock.calls.length, 3)
})

test('ComposerModelMenu renders three-state ACP status badges and keeps terminal button active for unauthenticated CLIs', () => {
  const models: ComposerModelOption[] = [
    { id: 'deepseek:deepseek-v4', label: 'DeepSeek V4', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-v4' },
  ]
  const presets = [
    {
      id: 'opencode',
      label: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
      commandLine: 'opencode acp',
      note: 'OpenCode',
      available: false,
      installed: false,
      authenticated: false,
      status: 'not_installed' as const,
      installedNative: false,
      viaNpx: false,
      installCommand: 'curl -fsSL https://opencode.ai/install | bash',
    },
    {
      id: 'gemini',
      label: 'Gemini CLI',
      command: 'gemini',
      args: ['--acp'],
      commandLine: 'gemini --acp',
      note: 'Google Gemini CLI',
      available: true,
      installed: true,
      authenticated: false,
      status: 'unauthenticated' as const,
      installedNative: true,
      viaNpx: false,
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      command: 'npx',
      args: ['-y', '@zed-industries/codex-acp'],
      commandLine: 'npx -y @zed-industries/codex-acp',
      note: 'OpenAI Codex CLI',
      available: true,
      installed: true,
      authenticated: true,
      status: 'ready' as const,
      installedNative: true,
      viaNpx: true,
    },
  ]

  const selectedAcp: string[] = []
  const openedTerminals: Array<{ cliId?: string; mode?: string }> = []
  const off = onAppEvent('biu:open-terminal-tab', (detail: OpenTerminalTabEventDetail | undefined) => {
    if (detail) openedTerminals.push({ cliId: detail.cliId, mode: detail.mode })
  })

  try {
    render(
      createElement(ComposerModelMenu, {
        models,
        current: models[0]!,
        endpointLabels: { deepseek: 'DeepSeek' },
        mode: { thinking: 'disabled', speed: 'slow', effort: 'max', context: '200k' },
        capabilities: inferModelCapabilities('deepseek-v4', 'deepseek'),
        acpSupported: true,
        acpPresets: presets,
        activeAcp: null,
        onSelect: () => undefined,
        onMode: () => undefined,
        onAddModels: () => undefined,
        onSelectAcp: (preset) => selectedAcp.push(preset.id),
      }),
    )

    fireEvent.click(screen.getByTestId('composer-acp-row'))

    // Order: ready (codex) -> unauthenticated (gemini) -> not_installed (opencode)
    const optionIds = Array.from(document.body.querySelectorAll('[data-testid^="composer-acp-option-"]'))
      .map((el) => el.getAttribute('data-testid'))
      .filter((id): id is string => Boolean(id && id !== 'composer-acp-option-native'))
    assert.deepEqual(optionIds, [
      'composer-acp-option-codex',
      'composer-acp-option-gemini',
      'composer-acp-option-opencode',
    ])

    // Ready: green dot + 已就绪 + terminal button
    const codexOpt = screen.getByTestId('composer-acp-option-codex')
    assert.equal(codexOpt.getAttribute('data-status'), 'ready')
    assert.match(codexOpt.textContent ?? '', /已就绪/)
    assert.ok(codexOpt.querySelector('.composer-acp-dot.is-ready'))
    assert.ok(screen.getByTestId('composer-acp-terminal-codex'))

    // Unauthenticated: amber dot + 未登录 (not green, not dimmed) + terminal button clickable
    const geminiOpt = screen.getByTestId('composer-acp-option-gemini')
    assert.equal(geminiOpt.getAttribute('data-status'), 'unauthenticated')
    assert.match(geminiOpt.textContent ?? '', /未登录/)
    assert.ok(geminiOpt.querySelector('.composer-acp-dot.is-unauthenticated'))
    assert.equal(geminiOpt.querySelector('.composer-acp-dot.is-ready'), null)
    assert.ok(geminiOpt.classList.contains('is-unauthenticated'))
    assert.equal(geminiOpt.classList.contains('is-uninstalled'), false)

    const geminiTerminalBtn = screen.getByTestId('composer-acp-terminal-gemini')
    fireEvent.click(geminiTerminalBtn)
    assert.deepEqual(openedTerminals, [{ cliId: 'gemini', mode: 'interactive' }])
    assert.equal(selectedAcp.length, 0)

    // Clicking unauthenticated row selects it without showing install hint
    fireEvent.click(geminiOpt)
    assert.deepEqual(selectedAcp, ['gemini'])
    assert.equal(screen.queryByTestId('composer-acp-install-hint'), null)

    // Not installed: grey dot + 未安装 + dimmed + no terminal button
    const openCodeOpt = screen.getByTestId('composer-acp-option-opencode')
    assert.equal(openCodeOpt.getAttribute('data-status'), 'not_installed')
    assert.match(openCodeOpt.textContent ?? '', /未安装/)
    assert.ok(openCodeOpt.querySelector('.composer-acp-dot.is-missing'))
    assert.ok(openCodeOpt.classList.contains('is-uninstalled'))
    assert.equal(screen.queryByTestId('composer-acp-terminal-opencode'), null)
  } finally {
    off()
  }
})

test('useComposerAcp promotes cached unauthenticated preset to ready when model probe succeeds', async () => {
  window.localStorage.setItem(
    'biu:composer-acp-presets:v1',
    JSON.stringify({
      supported: true,
      fetchedAt: Date.now(),
      presets: [
        {
          id: 'gemini',
          label: 'Gemini CLI',
          command: 'gemini',
          args: ['--acp'],
          commandLine: 'gemini --acp',
          note: 'Google Gemini CLI',
          available: true,
          installed: true,
          authenticated: false,
          status: 'unauthenticated',
          installedNative: true,
          viaNpx: false,
        },
      ],
    }),
  )

  callApiResultMock.mockImplementation(async (contract: unknown) => {
    if (contract === CONFIG_CONTRACTS.getAcpModels) {
      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          models: {
            currentModelId: 'gemini-2.5-pro',
            availableModels: [{ modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
          },
        },
      }
    }
    return { ok: false, status: 404 }
  })

  renderHook(() =>
    useComposerAcp({
      agentId: 'agent-auth-refresh',
      activeSession: {
        id: 'agent-auth-refresh',
        runtime: 'acp',
        acp: { preset: 'gemini', command: 'gemini', args: ['--acp'] },
      } as never,
      approvalMode: 'auto',
      modelOpen: true,
      ensureSession: async () => 'agent-auth-refresh',
    }),
  )

  await waitFor(() => {
    const raw = window.localStorage.getItem('biu:composer-acp-presets:v1')
    assert.ok(raw)
    const parsed = JSON.parse(raw) as { fetchedAt: number; presets: Array<{ status?: string; authenticated?: boolean }> }
    assert.equal(parsed.presets[0]?.status, 'ready')
    assert.equal(parsed.presets[0]?.authenticated, true)
    assert.equal(parsed.fetchedAt, 0)
  })
})
