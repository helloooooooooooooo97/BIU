import { callApiResult } from '@biu/web-client/typed-api'
import { CONFIG_CONTRACTS, SESSION_CONTRACTS } from '@biu/types/api-contracts'
import type { SessionAcpConfig, SessionRuntime } from '@biu/types/session'
import type { ApprovalMode, SessionListItem, SessionViewService } from '@biu/web-session-view'
import { useEffect, useRef, useState } from 'react'

export interface ComposerAcpPreset {
  id: string
  label: string
  shortLabel?: string
  command: string
  args: string[]
  commandLine: string
  note: string
  available: boolean
  installedNative?: boolean
  viaNpx?: boolean
  installCommand?: string
  resolvedPath?: string
}

export interface ComposerAcpModelOption {
  modelId: string
  name?: string
  description?: string
}

export interface ComposerAcpConfigOptionChoice {
  value: string
  name?: string
  description?: string
}

export interface ComposerAcpConfigOption {
  id: string
  name?: string
  category?: string
  type?: string
  currentValue?: string
  options: ComposerAcpConfigOptionChoice[]
}

export interface ComposerAcpModelCatalog {
  currentModelId?: string
  availableModels: ComposerAcpModelOption[]
  configOptions?: ComposerAcpConfigOption[]
}

interface AcpPresetsSnapshot {
  supported: boolean
  presets: ComposerAcpPreset[]
}

let cachedPresets: AcpPresetsSnapshot | null = null
let inflightPresets: Promise<AcpPresetsSnapshot | null> | null = null
const cachedModelsByKey = new Map<string, ComposerAcpModelCatalog>()
const failedProbeAtByKey = new Map<string, number>()
const inflightModelsByKey = new Map<string, Promise<ComposerAcpModelCatalog | null>>()
const NEGATIVE_PROBE_TTL_MS = 30_000

export function resetComposerAcpCache() {
  cachedPresets = null
  inflightPresets = null
  cachedModelsByKey.clear()
  failedProbeAtByKey.clear()
  inflightModelsByKey.clear()
}

function acpModelCacheKey(acp: Pick<SessionAcpConfig, 'command' | 'args'>): string {
  return JSON.stringify({
    command: acp.command.trim(),
    args: acp.args ?? [],
  })
}

function mergeCatalogWithSelectedModel(
  catalog: ComposerAcpModelCatalog | null,
  selectedModel?: string,
  selectedConfigOptions?: Record<string, string>,
): ComposerAcpModelCatalog | null {
  if (!catalog) return null
  const currentModelId = selectedModel?.trim() || catalog.currentModelId
  const configOptions = catalog.configOptions?.length
    ? catalog.configOptions.map((opt) => {
        const val = selectedConfigOptions?.[opt.id]?.trim()
        return val ? { ...opt, currentValue: val } : opt
      })
    : undefined
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels: catalog.availableModels,
    ...(configOptions?.length ? { configOptions } : {}),
  }
}

function parseConfigOptions(raw: unknown): ComposerAcpConfigOption[] {
  if (!Array.isArray(raw)) return []
  const out: ComposerAcpConfigOption[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = String(obj.id ?? '').trim()
    if (!id) continue
    const options = Array.isArray(obj.options)
      ? obj.options
          .filter((choice): choice is Record<string, unknown> => Boolean(choice && typeof choice === 'object'))
          .map((choice) => ({
            value: String(choice.value ?? '').trim(),
            ...(typeof choice.name === 'string' && choice.name.trim() ? { name: choice.name.trim() } : {}),
            ...(typeof choice.description === 'string' && choice.description.trim()
              ? { description: choice.description.trim() }
              : {}),
          }))
          .filter((choice) => choice.value.length > 0)
      : []
    if (!options.length) continue
    out.push({
      id,
      ...(typeof obj.name === 'string' && obj.name.trim() ? { name: obj.name.trim() } : {}),
      ...(typeof obj.category === 'string' && obj.category.trim() ? { category: obj.category.trim() } : {}),
      ...(typeof obj.type === 'string' && obj.type.trim() ? { type: obj.type.trim() } : {}),
      ...(typeof obj.currentValue === 'string' && obj.currentValue.trim()
        ? { currentValue: obj.currentValue.trim() }
        : {}),
      options,
    })
  }
  return out
}

function parseModelCatalog(raw: unknown): ComposerAcpModelCatalog | null {
  if (!raw || typeof raw !== 'object') return null
  const catalog = raw as { currentModelId?: unknown; availableModels?: unknown; configOptions?: unknown }
  const availableModels = Array.isArray(catalog.availableModels)
    ? catalog.availableModels
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          modelId: String(item.modelId ?? '').trim(),
          ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
          ...(typeof item.description === 'string' && item.description.trim()
            ? { description: item.description.trim() }
            : {}),
        }))
        .filter((item) => item.modelId.length > 0)
    : []
  const currentModelId =
    typeof catalog.currentModelId === 'string' && catalog.currentModelId.trim()
      ? catalog.currentModelId.trim()
      : undefined
  const configOptions = parseConfigOptions(catalog.configOptions)
  return availableModels.length || currentModelId || configOptions.length
    ? {
        ...(currentModelId ? { currentModelId } : {}),
        availableModels,
        ...(configOptions.length ? { configOptions } : {}),
      }
    : null
}

async function fetchAcpPresets(refresh = false): Promise<AcpPresetsSnapshot | null> {
  if (!refresh && cachedPresets) return cachedPresets
  if (!refresh && inflightPresets) return inflightPresets
  let promise: Promise<AcpPresetsSnapshot | null> | null = null
  promise = (async () => {
    try {
      const res = await callApiResult(CONFIG_CONTRACTS.getAcpPresets)
      if (!res.ok || !res.data || typeof res.data.supported !== 'boolean') return null
      const snap: AcpPresetsSnapshot = {
        supported: res.data.supported,
        presets: Array.isArray(res.data.presets) ? (res.data.presets as ComposerAcpPreset[]) : [],
      }
      cachedPresets = snap
      return snap
    } catch {
      return null
    } finally {
      if (inflightPresets === promise) inflightPresets = null
    }
  })()
  inflightPresets = promise
  return promise
}

async function fetchSessionAcpModels(agentId: string): Promise<ComposerAcpModelCatalog | null> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.inspector, { params: { id: agentId } })
    if (!res.ok || !res.data || typeof res.data !== 'object') return null
    return parseModelCatalog((res.data as { acpModels?: unknown }).acpModels)
  } catch {
    return null
  }
}

async function fetchPresetAcpModels(acp: SessionAcpConfig): Promise<ComposerAcpModelCatalog | null> {
  const key = acpModelCacheKey(acp)
  const cached = cachedModelsByKey.get(key)
  if (cached?.availableModels.length || cached?.configOptions?.length) {
    return mergeCatalogWithSelectedModel(cached, acp.model, acp.configOptions)
  }
  const failedAt = failedProbeAtByKey.get(key)
  if (failedAt && Date.now() - failedAt < NEGATIVE_PROBE_TTL_MS) {
    return null
  }
  const inflight = inflightModelsByKey.get(key)
  if (inflight) {
    const resolved = await inflight
    return mergeCatalogWithSelectedModel(resolved, acp.model, acp.configOptions)
  }
  let promise: Promise<ComposerAcpModelCatalog | null> | null = null
  promise = (async () => {
    try {
      const res = await callApiResult(CONFIG_CONTRACTS.getAcpModels, {
        body: {
          ...(acp.preset ? { preset: acp.preset } : {}),
          command: acp.command,
          ...(acp.args?.length ? { args: [...acp.args] } : {}),
          ...(acp.model ? { model: acp.model } : {}),
        },
      })
      if (!res.ok || !res.data) {
        failedProbeAtByKey.set(key, Date.now())
        return null
      }
      const parsed = parseModelCatalog(res.data.models)
      if (parsed?.availableModels.length || parsed?.configOptions?.length) {
        failedProbeAtByKey.delete(key)
        cachedModelsByKey.set(key, parsed)
      } else {
        failedProbeAtByKey.set(key, Date.now())
      }
      return parsed
    } catch {
      failedProbeAtByKey.set(key, Date.now())
      return null
    } finally {
      if (inflightModelsByKey.get(key) === promise) inflightModelsByKey.delete(key)
    }
  })()
  inflightModelsByKey.set(key, promise)
  const resolved = await promise
  return mergeCatalogWithSelectedModel(resolved, acp.model, acp.configOptions)
}

async function patchSessionRuntime(
  agentId: string,
  body: { runtime: SessionRuntime; acp?: Record<string, unknown> | null },
): Promise<boolean> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.updateConfig, {
      params: { id: agentId },
      body,
    })
    return res.ok
  } catch {
    return false
  }
}

async function postApprovalMode(mode: ApprovalMode): Promise<ApprovalMode | null> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.setApprovalMode, { body: { mode } })
    if (!res.ok) return null
    return res.data?.mode === 'hold' ? 'hold' : 'auto'
  } catch {
    return null
  }
}

export function acpPresetShortName(
  acp: SessionAcpConfig | null | undefined,
  presets: readonly ComposerAcpPreset[],
): string {
  if (!acp?.command) return ''
  if (acp.preset) {
    const matched = presets.find((item) => item.id === acp.preset)
    if (matched) return matched.label
  }
  const byCmd = presets.find(
    (item) =>
      item.command === acp.command &&
      JSON.stringify(item.args ?? []) === JSON.stringify(acp.args ?? []),
  )
  if (byCmd) return byCmd.label
  const base = acp.command.trim().split(/[\\/]/).pop() ?? acp.command
  if (base === 'gemini' || (acp.args ?? []).some((a) => a.includes('gemini-cli'))) return 'Gemini CLI'
  if (base === 'cursor-agent' || (base === 'agent' && (acp.args ?? []).includes('acp'))) return 'Cursor CLI'
  if (base === 'agy' || base === 'antigravity') return 'Antigravity CLI'
  if (base === 'opencode') return 'OpenCode'
  if ((acp.args ?? []).some((a) => a.includes('claude-code-acp'))) return 'Claude Code'
  if ((acp.args ?? []).some((a) => a.includes('codex-acp'))) return 'Codex CLI'
  return base
}

export function useComposerAcp(opts: {
  agentId: string | null
  activeSession: SessionListItem | null
  approvalMode: ApprovalMode
  modelOpen: boolean
  ensureSession: () => Promise<string | null>
  sessionView?: SessionViewService
}) {
  const { agentId, activeSession, approvalMode, modelOpen, ensureSession, sessionView } = opts
  const [acpSupported, setAcpSupported] = useState(Boolean(cachedPresets?.supported))
  const [acpPresets, setAcpPresets] = useState<ComposerAcpPreset[]>(cachedPresets?.presets ?? [])
  const [acpModelsEntry, setAcpModelsEntry] = useState<{ key: string; catalog: ComposerAcpModelCatalog } | null>(null)
  const [acpModelsLoading, setAcpModelsLoading] = useState(false)
  const [acpBusy, setAcpBusy] = useState(false)
  const [optimistic, setOptimistic] = useState<{
    agentId: string
    runtime: SessionRuntime
    acp?: SessionAcpConfig
  } | null>(null)
  const activeAcpRef = useRef<SessionAcpConfig | null>(null)
  const latestAcpKeyRef = useRef('')

  useEffect(() => {
    let cancelled = false
    void fetchAcpPresets(false).then((snap) => {
      if (cancelled || !snap) return
      setAcpSupported(snap.supported)
      setAcpPresets(snap.presets)
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!modelOpen) return
    let cancelled = false
    void fetchAcpPresets(true).then((snap) => {
      if (cancelled || !snap) return
      setAcpSupported(snap.supported)
      setAcpPresets(snap.presets)
    })
    return () => {
      cancelled = true
    }
  }, [modelOpen])

  const effectiveRuntime: SessionRuntime =
    optimistic && optimistic.agentId === agentId
      ? optimistic.runtime
      : activeSession?.runtime === 'acp'
        ? 'acp'
        : 'native'
  const activeAcp: SessionAcpConfig | null =
    effectiveRuntime === 'acp'
      ? (optimistic && optimistic.agentId === agentId ? (optimistic.acp ?? null) : (activeSession?.acp ?? null))
      : null
  const isAcp = effectiveRuntime === 'acp' && Boolean(activeAcp?.command)

  // 当服务端 sessions 列表同步完成后清理本地乐观态
  useEffect(() => {
    if (!optimistic || optimistic.agentId !== agentId) return
    const serverRuntime: SessionRuntime = activeSession?.runtime === 'acp' ? 'acp' : 'native'
    const serverPreset = activeSession?.acp?.preset ?? ''
    const serverCmd = activeSession?.acp?.command ?? ''
    const serverArgs = JSON.stringify(activeSession?.acp?.args ?? [])
    const serverModel = activeSession?.acp?.model ?? ''
    const serverOpts = JSON.stringify(activeSession?.acp?.configOptions ?? {})
    const optPreset = optimistic.acp?.preset ?? ''
    const optCmd = optimistic.acp?.command ?? ''
    const optArgs = JSON.stringify(optimistic.acp?.args ?? [])
    const optModel = optimistic.acp?.model ?? ''
    const optOpts = JSON.stringify(optimistic.acp?.configOptions ?? {})
    if (
      serverRuntime === optimistic.runtime &&
      serverPreset === optPreset &&
      serverCmd === optCmd &&
      serverArgs === optArgs &&
      serverModel === optModel &&
      serverOpts === optOpts
    ) {
      setOptimistic(null)
    }
  }, [
    activeSession?.acp?.args,
    activeSession?.acp?.command,
    activeSession?.acp?.configOptions,
    activeSession?.acp?.model,
    activeSession?.acp?.preset,
    activeSession?.runtime,
    agentId,
    optimistic,
  ])

  const activeAcpKey = isAcp && activeAcp ? acpModelCacheKey(activeAcp) : ''
  const activeAcpModel = activeAcp?.model ?? ''
  const activeAcpOptsKey = JSON.stringify(activeAcp?.configOptions ?? {})
  activeAcpRef.current = activeAcp
  latestAcpKeyRef.current = activeAcpKey

  const acpModels =
    activeAcpKey && acpModelsEntry?.key === activeAcpKey
      ? mergeCatalogWithSelectedModel(acpModelsEntry.catalog, activeAcpModel, activeAcp?.configOptions)
      : activeAcpKey && cachedModelsByKey.has(activeAcpKey)
        ? mergeCatalogWithSelectedModel(cachedModelsByKey.get(activeAcpKey) ?? null, activeAcpModel, activeAcp?.configOptions)
        : null

  // 切换代理或打开菜单时：严格按 activeAcpKey 隔离缓存，避免旧 CLI 模型串台与对象引用变更引起抖动
  useEffect(() => {
    const reqAcp = activeAcpRef.current
    if (!isAcp || !reqAcp || !activeAcpKey) {
      setAcpModelsEntry(null)
      setAcpModelsLoading(false)
      return
    }
    const parsedOpts = reqAcp.configOptions
    const cached = mergeCatalogWithSelectedModel(cachedModelsByKey.get(activeAcpKey) ?? null, activeAcpModel, parsedOpts)
    const hasCached = Boolean(cached?.availableModels.length || cached?.configOptions?.length)
    if (cached && hasCached) {
      setAcpModelsEntry((prev) =>
        prev?.key === activeAcpKey && prev.catalog === cached ? prev : { key: activeAcpKey, catalog: cached },
      )
    } else {
      setAcpModelsEntry((prev) => (prev && prev.key !== activeAcpKey ? null : prev))
    }
    if (!modelOpen && hasCached) {
      setAcpModelsLoading(false)
      return
    }
    if (hasCached) {
      setAcpModelsLoading(false)
      return
    }
    let cancelled = false
    setAcpModelsLoading(true)
    void (async () => {
      try {
        let nextCatalog: ComposerAcpModelCatalog | null = null
        if (agentId) {
          const fromInspector = await fetchSessionAcpModels(agentId)
          if (fromInspector?.availableModels.length || fromInspector?.configOptions?.length) {
            cachedModelsByKey.set(activeAcpKey, fromInspector)
            nextCatalog = mergeCatalogWithSelectedModel(fromInspector, activeAcpModel, parsedOpts)
          }
        }
        if (!(nextCatalog?.availableModels.length || nextCatalog?.configOptions?.length) && acpSupported) {
          nextCatalog = await fetchPresetAcpModels(reqAcp)
        }
        if (cancelled || latestAcpKeyRef.current !== activeAcpKey) return
        if (nextCatalog?.availableModels.length || nextCatalog?.configOptions?.length) {
          setAcpModelsEntry({ key: activeAcpKey, catalog: nextCatalog })
        } else {
          setAcpModelsEntry((prev) => (prev?.key === activeAcpKey ? prev : null))
        }
      } finally {
        if (!cancelled && latestAcpKeyRef.current === activeAcpKey) {
          setAcpModelsLoading(false)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [acpSupported, activeAcpKey, activeAcpModel, activeAcpOptsKey, agentId, isAcp, modelOpen])

  async function selectAcpPreset(preset: ComposerAcpPreset): Promise<boolean> {
    if (acpBusy) return false
    setAcpBusy(true)
    const targetId = agentId || (await ensureSession())
    if (!targetId) {
      setAcpBusy(false)
      return false
    }
    const nextAcp: SessionAcpConfig = {
      preset: preset.id,
      command: preset.command,
      args: [...preset.args],
    }
    const nextKey = acpModelCacheKey(nextAcp)
    latestAcpKeyRef.current = nextKey
    activeAcpRef.current = nextAcp
    setOptimistic({ agentId: targetId, runtime: 'acp', acp: nextAcp })
    const cachedNext = mergeCatalogWithSelectedModel(
      cachedModelsByKey.get(nextKey) ?? null,
      nextAcp.model,
      nextAcp.configOptions,
    )
    setAcpModelsEntry(cachedNext ? { key: nextKey, catalog: cachedNext } : null)
    const ok = await patchSessionRuntime(targetId, {
      runtime: 'acp',
      acp: { preset: preset.id, command: preset.command, args: [...preset.args] },
    })
    if (ok) {
      await sessionView?.refreshSessions({ refresh: true })
    } else {
      setOptimistic(null)
    }
    setAcpBusy(false)
    return ok
  }

  async function selectAcpSubModel(modelId: string): Promise<boolean> {
    if (acpBusy || !agentId || !activeAcp) return false
    setAcpBusy(true)
    const trimmed = modelId.trim()
    const nextAcp: SessionAcpConfig = {
      ...activeAcp,
      ...(trimmed ? { model: trimmed } : {}),
    }
    if (!trimmed) delete nextAcp.model
    setOptimistic({ agentId, runtime: 'acp', acp: nextAcp })
    const ok = await patchSessionRuntime(agentId, {
      runtime: 'acp',
      acp: { ...nextAcp },
    })
    if (ok) {
      const key = acpModelCacheKey(nextAcp)
      setAcpModelsEntry((prev) =>
        prev && prev.key === key
          ? { key, catalog: { ...prev.catalog, currentModelId: trimmed || undefined } }
          : prev,
      )
      await sessionView?.refreshSessions({ refresh: true })
    } else {
      setOptimistic(null)
    }
    setAcpBusy(false)
    return ok
  }

  async function selectAcpConfigOption(configId: string, value: string): Promise<boolean> {
    if (acpBusy || !agentId || !activeAcp) return false
    const cid = configId.trim()
    const val = value.trim()
    if (!cid || !val) return false
    setAcpBusy(true)
    const nextConfigOptions = { ...(activeAcp.configOptions ?? {}), [cid]: val }
    const nextAcp: SessionAcpConfig = {
      ...activeAcp,
      configOptions: nextConfigOptions,
    }
    if (cid === 'model') delete nextAcp.model
    setOptimistic({ agentId, runtime: 'acp', acp: nextAcp })
    const ok = await patchSessionRuntime(agentId, {
      runtime: 'acp',
      acp: { ...nextAcp },
    })
    if (ok) {
      const key = acpModelCacheKey(nextAcp)
      setAcpModelsEntry((prev) =>
        prev && prev.key === key
          ? {
              key,
              catalog: {
                ...prev.catalog,
                configOptions: prev.catalog.configOptions?.map((opt) =>
                  opt.id === cid ? { ...opt, currentValue: val } : opt,
                ),
              },
            }
          : prev,
      )
      await sessionView?.refreshSessions({ refresh: true })
    } else {
      setOptimistic(null)
    }
    setAcpBusy(false)
    return ok
  }

  async function switchToNative(): Promise<boolean> {
    if (!isAcp) return true
    if (!agentId) return true
    setAcpBusy(true)
    setOptimistic({ agentId, runtime: 'native' })
    setAcpModelsEntry(null)
    const ok = await patchSessionRuntime(agentId, { runtime: 'native' })
    if (ok) {
      await sessionView?.refreshSessions({ refresh: true })
    } else {
      setOptimistic(null)
    }
    setAcpBusy(false)
    return ok
  }

  async function toggleApprovalMode(): Promise<void> {
    const nextMode: ApprovalMode = approvalMode === 'hold' ? 'auto' : 'hold'
    const applied = await postApprovalMode(nextMode)
    if (applied && sessionView) {
      await sessionView.refreshApprovals()
    }
  }

  const fullPresetLabel = isAcp ? acpPresetShortName(activeAcp, acpPresets) : ''
  const acpLabel = fullPresetLabel.replace(/\s+CLI$/i, '') || fullPresetLabel
  const configOptions = acpModels?.configOptions ?? []
  const modelOpt = configOptions.find((o) => o.id === 'model' || o.category === 'model')
  const thoughtOpt = configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level')
  const modelOptVal = modelOpt ? activeAcp?.configOptions?.[modelOpt.id] || modelOpt.currentValue || '' : ''
  const modelOptLabel = modelOpt
    ? (modelOpt.options.find((c) => c.value === modelOptVal)?.name ?? modelOptVal)
    : ''
  const thoughtOptVal = thoughtOpt ? activeAcp?.configOptions?.[thoughtOpt.id] || thoughtOpt.currentValue || '' : ''
  const thoughtOptLabel = thoughtOpt
    ? (thoughtOpt.options.find((c) => c.value === thoughtOptVal)?.name ?? thoughtOptVal)
    : ''
  const acpModelName = isAcp
    ? modelOptLabel
      ? `${modelOptLabel}${thoughtOptLabel ? ` · ${thoughtOptLabel}` : ''}`
      : (acpModels?.availableModels.find((m) => m.modelId === (activeAcp?.model || acpModels.currentModelId))?.name ??
          activeAcp?.model ??
          acpModels?.currentModelId ??
          '')
    : ''

  return {
    acpSupported,
    acpPresets,
    acpModels,
    acpModelsLoading,
    acpBusy,
    isAcp,
    activeAcp,
    acpLabel,
    acpModelName,
    selectAcpPreset,
    selectAcpSubModel,
    selectAcpConfigOption,
    switchToNative,
    toggleApprovalMode,
  }
}
