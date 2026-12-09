import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { ensureNamespaceLoaded, setLocalePreference } from '@biu/public-i18n'
import {
  EFFORT_KNOB,
  THINKING_KNOB,
  findEndpointPreset,
  localizeEndpointLabel,
  localizeEndpointNote,
  localizeEndpointPlaceholder,
  localizeKnobLabel,
  localizeModelLabel,
  localizeModelNote,
} from '../../shared/model-catalog.ts'
import { CHAT_I18N_NS, tChat } from './index.ts'
import { zhCN } from './zh-CN.ts'
import { enUS } from './en-US.ts'

afterEach(() => {
  setLocalePreference('zh-CN')
})

test('core-chat zh-CN and en-US dictionaries have 100% key parity', () => {
  assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort())
  assert.ok(Object.keys(zhCN).length >= 200)
})

test('core-chat registers zh-CN synchronously and loads en-US lazily', async () => {
  setLocalePreference('zh-CN')
  assert.equal(tChat('view.chat'), '聊天')
  assert.equal(tChat('modelMenu.searchPlaceholder'), '搜索模型')

  const loaded = await ensureNamespaceLoaded(CHAT_I18N_NS, 'en-US')
  assert.equal(loaded, true)
  setLocalePreference('en-US')
  assert.equal(tChat('view.chat'), 'Chat')
  assert.equal(tChat('modelMenu.searchPlaceholder'), 'Search models')
})

test('model-catalog localization helpers localize builtin presets and preserve custom edits', async () => {
  await ensureNamespaceLoaded(CHAT_I18N_NS, 'en-US')

  const dashscope = findEndpointPreset('dashscope')!
  const gemini = findEndpointPreset('gemini-openai')!
  const ollama = findEndpointPreset('ollama')!

  assert.equal(localizeEndpointLabel(dashscope, 'zh-CN'), '通义千问（DashScope）')
  assert.equal(localizeEndpointLabel(dashscope, 'en-US'), 'Qwen (DashScope)')
  assert.equal(localizeEndpointLabel(gemini, 'en-US'), 'Google Gemini (OpenAI Compatible)')
  assert.equal(localizeEndpointLabel({ id: 'dashscope', label: 'My Custom DashScope' }, 'en-US'), 'My Custom DashScope')

  assert.equal(localizeEndpointNote(dashscope, 'en-US'), 'Alibaba Cloud Compatible Mode')
  assert.equal(localizeEndpointPlaceholder(ollama, 'en-US'), 'ollama (optional)')

  assert.equal(localizeModelLabel({ id: 'lmstudio-local', label: '当前加载模型' }, 'en-US'), 'Currently loaded model')
  assert.equal(localizeModelLabel({ id: 'lmstudio-local', label: 'Custom Model' }, 'en-US'), 'Custom Model')
  assert.equal(localizeModelNote('深度推理', 'en-US'), 'Deep Reasoning')
  assert.equal(localizeModelNote('custom note', 'en-US'), 'custom note')

  assert.equal(localizeKnobLabel(THINKING_KNOB, 'zh-CN'), '思考')
  assert.equal(localizeKnobLabel(THINKING_KNOB, 'en-US'), 'Thinking')
  assert.equal(localizeKnobLabel(EFFORT_KNOB, 'en-US'), 'Effort')
})
