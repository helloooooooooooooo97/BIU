import { onAppEvent } from '@biu/web-client/app-events'
import { runWithFinally } from '@biu/web-client/async-utils'
import { useEffect, useState } from 'react'
import {
  EFFORT_KNOB,
  THINKING_KNOB,
  type ContextWindow,
  type ModelCapabilities,
  type ModelModeValues,
  type ReasoningEffort,
  type SpeedMode,
  type ThinkingMode,
} from '../shared/model-catalog.ts'
import { getChatConfig } from './chat-config.ts'
import {
  matchModelOption,
  normalizeModelCatalog,
  parseEndpointConfig,
  postChatConfig,
  type ChatConfigPayload,
  type ModelOption,
  type ToolCatalogItem,
} from './composer-helpers.ts'

const DEFAULT_MODEL_OPTION: ModelOption = {
  id: 'deepseek-flash',
  label: 'DeepSeek Flash',
  provider: 'deepseek',
  endpointId: 'deepseek',
  model: 'deepseek-v4-flash',
}

export function useComposerModel(modelOpen: boolean) {
  const [catalog, setCatalog] = useState<ToolCatalogItem[]>([])
  const [modelOption, setModelOption] = useState<ModelOption>(DEFAULT_MODEL_OPTION)
  const [modelBusy, setModelBusy] = useState(false)
  const [thinking, setThinking] = useState<ThinkingMode>('disabled')
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('max')
  const [contextWindow, setContextWindow] = useState<ContextWindow>('200k')
  const [speed, setSpeed] = useState<SpeedMode>('slow')
  const [modelCaps, setModelCaps] = useState<ModelCapabilities>({ knobs: [THINKING_KNOB, EFFORT_KNOB] })
  /** 全部目录模型（含未配置的），用于下拉只展示已配置入口，但当前选中可能来自任一。 */
  const [allModels, setAllModels] = useState<ModelOption[]>([])
  /** 各入口是否已配置 token（key = endpointId）。 */
  const [modelProviders, setModelProviders] = useState<Record<string, boolean> | null>(null)
  /** 入口展示名 */
  const [endpointLabels, setEndpointLabels] = useState<Record<string, string>>({})

  function applyModeFields(data: {
    thinking?: ThinkingMode
    reasoningEffort?: ReasoningEffort
    contextWindow?: ContextWindow
    speed?: SpeedMode
    capabilities?: ModelCapabilities
  }) {
    if (data.thinking === 'enabled' || data.thinking === 'disabled') setThinking(data.thinking)
    if (data.reasoningEffort === 'high' || data.reasoningEffort === 'max') setReasoningEffort(data.reasoningEffort)
    if (data.contextWindow === '200k' || data.contextWindow === '1m') setContextWindow(data.contextWindow)
    if (data.speed === 'fast' || data.speed === 'slow') setSpeed(data.speed)
    if (data.capabilities) setModelCaps(data.capabilities)
  }

  useEffect(() => {
    let cancelled = false

    function applyConfig(data: ChatConfigPayload) {
      if (cancelled) return
      const items = Array.isArray(data.toolCatalog) ? data.toolCatalog : []
      setCatalog(items.filter((item) => item?.name))
      const models = normalizeModelCatalog(data.modelCatalog)
      if (models.length) {
        setAllModels(models)
        if (data.provider && data.model) {
          setModelOption(matchModelOption(models, data.provider, data.model))
        }
      } else if (data.provider && data.model) {
        setModelOption(matchModelOption([], data.provider, data.model))
      }
      applyModeFields(data)
      const { providers, labels } = parseEndpointConfig(data, true)
      if (Object.keys(providers).length) setModelProviders(providers)
      setEndpointLabels(labels)
    }

    function reload() {
      void getChatConfig<ChatConfigPayload>()
        .then((data) => {
          if (data) applyConfig(data)
        })
        .catch(() => {
          /* ignore */
        })
    }

    reload()
    const off = onAppEvent('biu:chat-config-changed', () => reload())
    return () => {
      cancelled = true
      off()
    }
  }, [])

  useEffect(() => {
    if (!modelOpen) return
    // 打开下拉时强制刷新，保证 Settings 里新加的模型立刻可见
    void getChatConfig<ChatConfigPayload>({ refresh: true })
      .then((data) => {
        if (!data) return
        const models = normalizeModelCatalog(data.modelCatalog)
        if (models.length) {
          setAllModels(models)
          if (typeof data.provider === 'string' && typeof data.model === 'string') {
            setModelOption(matchModelOption(models, data.provider, data.model))
          }
        }
        const { providers, labels } = parseEndpointConfig(data, false)
        if (Object.keys(providers).length) setModelProviders(providers)
        setEndpointLabels((prev) => ({ ...prev, ...labels }))
      })
      .catch(() => {
        /* ignore */
      })
  }, [modelOpen])

  async function selectModel(option: ModelOption) {
    if (modelBusy || option.id === modelOption.id) return
    setModelBusy(true)
    await runWithFinally(
      async () => {
        const data = await postChatConfig<{
          provider?: string
          model?: string
          thinking?: ThinkingMode
          reasoningEffort?: ReasoningEffort
          contextWindow?: ContextWindow
          speed?: SpeedMode
          capabilities?: ModelCapabilities
        }>({
          endpointId: option.endpointId,
          provider: option.provider,
          model: option.model,
        })
        if (!data) return
        if (data.provider && data.model) setModelOption(matchModelOption(allModels, data.provider, data.model))
        else setModelOption(option)
        applyModeFields(data)
      },
      () => setModelBusy(false),
    )
  }

  async function patchModelMode(next: Partial<ModelModeValues>) {
    setModelBusy(true)
    await runWithFinally(
      async () => {
        const data = await postChatConfig<{
          thinking?: ThinkingMode
          reasoningEffort?: ReasoningEffort
          contextWindow?: ContextWindow
          speed?: SpeedMode
          capabilities?: ModelCapabilities
        }>({
          thinking: next.thinking,
          speed: next.speed,
          reasoningEffort: next.effort,
          contextWindow: next.context,
        })
        if (!data) return
        applyModeFields(data)
      },
      () => setModelBusy(false),
    )
  }

  return {
    catalog,
    setCatalog,
    modelOption,
    modelBusy,
    thinking,
    reasoningEffort,
    contextWindow,
    speed,
    modelCaps,
    allModels,
    modelProviders,
    endpointLabels,
    selectModel,
    patchModelMode,
  }
}
