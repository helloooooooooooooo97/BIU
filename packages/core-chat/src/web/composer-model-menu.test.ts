/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { inferModelCapabilities, type ModelModeValues } from '../shared/model-catalog.ts'
import { modelKnobs } from './model-mode.tsx'
import { ComposerModelMenu, placeComposerModelFlyout, type ComposerModelOption } from './composer-model-menu.tsx'

afterEach(() => {
  cleanup()
})

test('model flyout opens left when the panel sits on the right edge', () => {
  const box = placeComposerModelFlyout({ left: 1100, right: 1328, bottom: 700 }, 200, 1440, 800)
  assert.equal(box.left, 1100 - 6 - 200)
  assert.equal(box.bottom, 100)
})

test('model flyout opens right when there is room', () => {
  const box = placeComposerModelFlyout({ left: 40, right: 268, bottom: 700 }, 200, 1440, 800)
  assert.equal(box.left, 268 + 6)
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
