import { callApiResult } from '@biu/web-client/typed-api'
import { CONFIG_CONTRACTS, SESSION_CONTRACTS } from '@biu/types/api-contracts'
import type { SessionAcpConfig, SessionRuntime } from '@biu/types/session'
import type { ApprovalMode, SessionListItem, SessionViewService } from '@biu/web-session-view'
import { useEffect, useState } from 'react'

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

export interface ComposerAcpModelCatalog {
  currentModelId?: string
  availableModels: ComposerAcpModelOption[]
}

interface AcpPresetsSnapshot {
  supported: boolean
  presets: ComposerAcpPreset[]
}

let cachedPresets: AcpPresetsSnapshot | null = null
let inflightPresets: Promise<AcpPresetsSnapshot | null> | null = null
const cachedModelsByKey = new Map<string, ComposerAcpModelCatalog>()
const inflightModelsByKey = new Map<string, Promise<ComposerAcpModelCatalog | null>>()

export function resetComposerAcpCache() {
  cachedPresets = null
  inflightPresets = null
  cachedModelsByKey.clear()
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
): ComposerAcpModelCatalog | null {
  if (!catalog) return null
  const currentModelId = selectedModel?.trim() || catalog.currentModelId
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels: catalog.availableModels,
  }
}

function parseModelCatalog(raw: unknown): ComposerAcpModelCatalog | null {
  if (!raw || typeof raw !== 'object') return null
  const catalog = raw as { currentModelId?: unknown; availableModels?: unknown }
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
  return availableModels.length || currentModelId
    ? { ...(currentModelId ? { currentModelId } : {}), availableModels }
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
  if (cached?.availableModels.length) {
    return mergeCatalogWithSelectedModel(cached, acp.model)
  }
  const inflight = inflightModelsByKey.get(key)
  if (inflight) {
    const resolved = await inflight
    return mergeCatalogWithSelectedModel(resolved, acp.model)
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
      if (!res.ok || !res.data) return null
      const parsed = parseModelCatalog(res.data.models)
      if (parsed?.availableModels.length) {
        cachedModelsByKey.set(key, parsed)
      }
      return parsed
    } catch {
      return null
    } finally {
      if (inflightModelsByKey.get(key) === promise) inflightModelsByKey.delete(key)
    }
  })()
  inflightModelsByKey.set(key, promise)
  const resolved = await promise
  return mergeCatalogWithSelectedModel(resolved, acp.model)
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
  const [acpModels, setAcpModels] = useState<ComposerAcpModelCatalog | null>(null)
  const [acpModelsLoading, setAcpModelsLoading] = useState(false)
  const [acpBusy, setAcpBusy] = useState(false)
  const [optimistic, setOptimistic] = useState<{
    agentId: string
    runtime: SessionRuntime
    acp?: SessionAcpConfig
  } | null>(null)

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
    const serverCmd = activeSession?.acp?.command ?? ''
    const serverModel = activeSession?.acp?.model ?? ''
    const optCmd = optimistic.acp?.command ?? ''
    const optModel = optimistic.acp?.model ?? ''
    if (serverRuntime === optimistic.runtime && serverCmd === optCmd && serverModel === optModel) {
      setOptimistic(null)
    }
  }, [activeSession?.acp?.command, activeSession?.acp?.model, activeSession?.runtime, agentId, optimistic])

  const activeAcpKey = isAcp && activeAcp ? acpModelCacheKey(activeAcp) : ''
  const activeAcpModel = activeAcp?.model ?? ''

  // 切换代理或打开菜单时：先命中前端缓存，再读活跃进程 inspector，若仍空则通过 /api/chat/acp/models 主动探测并缓存
  useEffect(() => {
    if (!isAcp || !activeAcp || !activeAcpKey) {
      setAcpModels(null)
      setAcpModelsLoading(false)
      return
    }
    const cached = mergeCatalogWithSelectedModel(cachedModelsByKey.get(activeAcpKey) ?? null, activeAcpModel)
    if (cached?.availableModels.length) {
      setAcpModels(cached)
    }
    if (!modelOpen && cached?.availableModels.length) {
      setAcpModelsLoading(false)
      return
    }
    let cancelled = false
    setAcpModelsLoading(!cached?.availableModels.length)
    void (async () => {
      try {
        let nextCatalog: ComposerAcpModelCatalog | null = null
        if (agentId) {
          const fromInspector = await fetchSessionAcpModels(agentId)
          if (fromInspector?.availableModels.length) {
            cachedModelsByKey.set(activeAcpKey, fromInspector)
            nextCatalog = mergeCatalogWithSelectedModel(fromInspector, activeAcpModel)
          }
        }
        if (!nextCatalog?.availableModels.length && acpSupported) {
          nextCatalog = await fetchPresetAcpModels(activeAcp)
        }
        if (cancelled) return
        if (nextCatalog?.availableModels.length) {
          setAcpModels(nextCatalog)
        } else if (cached?.availableModels.length) {
          setAcpModels(cached)
        }
      } finally {
        if (!cancelled) setAcpModelsLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [acpSupported, activeAcp, activeAcpKey, activeAcpModel, agentId, isAcp, modelOpen])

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
    setOptimistic({ agentId: targetId, runtime: 'acp', acp: nextAcp })
    const cachedNext = mergeCatalogWithSelectedModel(
      cachedModelsByKey.get(acpModelCacheKey(nextAcp)) ?? null,
      nextAcp.model,
    )
    setAcpModels(cachedNext)
    if (!cachedNext?.availableModels.length && acpSupported) {
      void fetchPresetAcpModels(nextAcp)
    }
    const ok = await patchSessionRuntime(targetId, {
      runtime: 'acp',
      acp: { preset: preset.id, command: preset.command, args: [...preset.args] },
    })
    if (ok) {
      void sessionView?.refreshSessions({ refresh: true })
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
      setAcpModels((prev) => (prev ? { ...prev, currentModelId: trimmed || undefined } : prev))
      void sessionView?.refreshSessions({ refresh: true })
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
    setAcpModels(null)
    const ok = await patchSessionRuntime(agentId, { runtime: 'native' })
    if (ok) {
      void sessionView?.refreshSessions({ refresh: true })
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
  const acpModelName = isAcp
    ? (acpModels?.availableModels.find((m) => m.modelId === (activeAcp?.model || acpModels.currentModelId))?.name ??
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
    switchToNative,
    toggleApprovalMode,
  }
}
