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

const ACP_PRESETS_STORAGE_KEY = 'biu:composer-acp-presets:v1'
const ACP_MODELS_STORAGE_KEY = 'biu:composer-acp-models:v1'
const PRESETS_REVALIDATE_TTL_MS = 30_000
const PERSISTED_CATALOG_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_PERSISTED_CATALOGS = 20
const NEGATIVE_PROBE_TTL_MS = 30_000

let storageHydrated = false
let cachedPresets: AcpPresetsSnapshot | null = null
let cachedPresetsFetchedAt = 0
let inflightPresets: Promise<AcpPresetsSnapshot | null> | null = null
const cachedModelsByKey = new Map<string, ComposerAcpModelCatalog>()
const cachedModelsUpdatedAt = new Map<string, number>()
const failedProbeAtByKey = new Map<string, number>()
const failedInspectorAtByKey = new Map<string, number>()
const inflightModelsByKey = new Map<string, Promise<ComposerAcpModelCatalog | null>>()

function readStorageItem(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorageItem(key: string, value: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(key, value)
  } catch {
    /* ignore storage quota / privacy errors */
  }
}

function removeStorageItem(key: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.removeItem(key)
  } catch {
    /* ignore storage errors */
  }
}

function sanitizePresets(raw: unknown): ComposerAcpPreset[] {
  if (!Array.isArray(raw)) return []
  const out: ComposerAcpPreset[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    if (typeof obj.id !== 'string' || !obj.id.trim()) continue
    if (typeof obj.label !== 'string' || !obj.label.trim()) continue
    if (typeof obj.command !== 'string' || !obj.command.trim()) continue
    const args = Array.isArray(obj.args) ? obj.args.filter((a): a is string => typeof a === 'string') : []
    out.push({
      id: obj.id,
      label: obj.label,
      ...(typeof obj.shortLabel === 'string' ? { shortLabel: obj.shortLabel } : {}),
      command: obj.command,
      args,
      commandLine: typeof obj.commandLine === 'string' ? obj.commandLine : [obj.command, ...args].join(' '),
      note: typeof obj.note === 'string' ? obj.note : '',
      available: Boolean(obj.available),
      ...(typeof obj.installedNative === 'boolean' ? { installedNative: obj.installedNative } : {}),
      ...(typeof obj.viaNpx === 'boolean' ? { viaNpx: obj.viaNpx } : {}),
      ...(typeof obj.installCommand === 'string' ? { installCommand: obj.installCommand } : {}),
      ...(typeof obj.resolvedPath === 'string' ? { resolvedPath: obj.resolvedPath } : {}),
    })
  }
  return out
}

function hydrateFromStorage(): void {
  if (storageHydrated) return
  storageHydrated = true
  const rawPresets = readStorageItem(ACP_PRESETS_STORAGE_KEY)
  if (rawPresets) {
    try {
      const parsed = JSON.parse(rawPresets) as { supported?: unknown; presets?: unknown; fetchedAt?: unknown }
      if (parsed && typeof parsed.supported === 'boolean') {
        cachedPresets = {
          supported: parsed.supported,
          presets: sanitizePresets(parsed.presets),
        }
        cachedPresetsFetchedAt =
          typeof parsed.fetchedAt === 'number' && Number.isFinite(parsed.fetchedAt) ? parsed.fetchedAt : 0
      }
    } catch {
      /* ignore corrupt presets cache */
    }
  }
  const rawModels = readStorageItem(ACP_MODELS_STORAGE_KEY)
  if (rawModels) {
    try {
      const parsed = JSON.parse(rawModels) as Record<string, { catalog?: unknown; updatedAt?: unknown }>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const now = Date.now()
        for (const [key, entry] of Object.entries(parsed)) {
          if (!key || !entry || typeof entry !== 'object') continue
          const updatedAt =
            typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0
          if (updatedAt > 0 && now - updatedAt >= PERSISTED_CATALOG_TTL_MS) continue
          const catalog = parseModelCatalog(entry.catalog)
          if (catalog?.availableModels.length || catalog?.configOptions?.length) {
            cachedModelsByKey.set(key, catalog)
            cachedModelsUpdatedAt.set(key, updatedAt || now)
          }
        }
      }
    } catch {
      /* ignore corrupt models cache */
    }
  }
}

function persistPresetsSnapshot(snap: AcpPresetsSnapshot, fetchedAt: number): void {
  cachedPresets = snap
  cachedPresetsFetchedAt = fetchedAt
  writeStorageItem(ACP_PRESETS_STORAGE_KEY, JSON.stringify({ ...snap, fetchedAt }))
}

function saveModelCatalog(key: string, catalog: ComposerAcpModelCatalog): void {
  if (!catalog.availableModels.length && !catalog.configOptions?.length) return
  const now = Date.now()
  failedProbeAtByKey.delete(key)
  cachedModelsByKey.set(key, catalog)
  cachedModelsUpdatedAt.set(key, now)
  const ordered = [...cachedModelsByKey.entries()]
    .map(([k, cat]) => ({ key: k, catalog: cat, updatedAt: cachedModelsUpdatedAt.get(k) ?? now }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PERSISTED_CATALOGS)
  const payload: Record<string, { catalog: ComposerAcpModelCatalog; updatedAt: number }> = {}
  for (const item of ordered) {
    payload[item.key] = { catalog: item.catalog, updatedAt: item.updatedAt }
  }
  writeStorageItem(ACP_MODELS_STORAGE_KEY, JSON.stringify(payload))
}

export function resetComposerAcpCache() {
  storageHydrated = false
  cachedPresets = null
  cachedPresetsFetchedAt = 0
  inflightPresets = null
  cachedModelsByKey.clear()
  cachedModelsUpdatedAt.clear()
  failedProbeAtByKey.clear()
  failedInspectorAtByKey.clear()
  inflightModelsByKey.clear()
  removeStorageItem(ACP_PRESETS_STORAGE_KEY)
  removeStorageItem(ACP_MODELS_STORAGE_KEY)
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

function isPresetsStale(now = Date.now()): boolean {
  return !cachedPresets || cachedPresetsFetchedAt <= 0 || now - cachedPresetsFetchedAt >= PRESETS_REVALIDATE_TTL_MS
}

async function fetchAcpPresets(refresh = false): Promise<AcpPresetsSnapshot | null> {
  hydrateFromStorage()
  if (!refresh && cachedPresets && !isPresetsStale()) return cachedPresets
  if (inflightPresets) return inflightPresets
  let promise: Promise<AcpPresetsSnapshot | null> | null = null
  promise = (async () => {
    try {
      const res = await callApiResult(CONFIG_CONTRACTS.getAcpPresets)
      if (!res.ok || !res.data || typeof res.data.supported !== 'boolean') return null
      const snap: AcpPresetsSnapshot = {
        supported: res.data.supported,
        presets: sanitizePresets(res.data.presets),
      }
      persistPresetsSnapshot(snap, Date.now())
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
  hydrateFromStorage()
  const key = acpModelCacheKey(acp)
  const cached = cachedModelsByKey.get(key)
  if (cached?.availableModels.length || cached?.configOptions?.length) {
    return mergeCatalogWithSelectedModel(cached, acp.model, acp.configOptions)
  }
  if (cachedPresets?.supported === false) {
    return null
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
        if (res.status === 403) {
          persistPresetsSnapshot({ supported: false, presets: [] }, Date.now())
        }
        failedProbeAtByKey.set(key, Date.now())
        return null
      }
      const parsed = parseModelCatalog(res.data.models)
      if (parsed?.availableModels.length || parsed?.configOptions?.length) {
        saveModelCatalog(key, parsed)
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
  const [acpSupported, setAcpSupported] = useState(() => {
    hydrateFromStorage()
    return Boolean(cachedPresets?.supported)
  })
  const [acpPresets, setAcpPresets] = useState<ComposerAcpPreset[]>(() => {
    hydrateFromStorage()
    return cachedPresets?.presets ?? []
  })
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
    hydrateFromStorage()
    if (!isPresetsStale()) return
    let cancelled = false
    void fetchAcpPresets(Boolean(cachedPresets)).then((snap) => {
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
    hydrateFromStorage()
    if (!isPresetsStale()) return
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

  const serverMatchesActiveAcp = Boolean(
    isAcp &&
      activeSession?.runtime === 'acp' &&
      activeSession.acp?.command &&
      acpModelCacheKey(activeSession.acp) === activeAcpKey,
  )

  // 切换代理或打开菜单时：严格按 activeAcpKey 隔离缓存；未命中时并行请求 inspector 与 models 消除串行瀑布
  useEffect(() => {
    hydrateFromStorage()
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
      const nextSerialized = JSON.stringify(cached)
      setAcpModelsEntry((prev) =>
        prev?.key === activeAcpKey && JSON.stringify(prev.catalog) === nextSerialized
          ? prev
          : { key: activeAcpKey, catalog: cached },
      )
      setAcpModelsLoading(false)
      return
    }
    setAcpModelsEntry((prev) => (prev && prev.key !== activeAcpKey ? null : prev))

    const now = Date.now()
    const inspectorKey = agentId ? `${agentId}\0${activeAcpKey}` : ''
    const inspectorFailedAt = inspectorKey ? failedInspectorAtByKey.get(inspectorKey) : undefined
    const allowInspector = Boolean(
      agentId &&
        serverMatchesActiveAcp &&
        !(inspectorFailedAt && now - inspectorFailedAt < NEGATIVE_PROBE_TTL_MS),
    )
    const probeFailedAt = failedProbeAtByKey.get(activeAcpKey)
    const allowProbe =
      cachedPresets?.supported !== false && !(probeFailedAt && now - probeFailedAt < NEGATIVE_PROBE_TTL_MS)

    if (!allowInspector && !allowProbe) {
      setAcpModelsLoading(false)
      return
    }

    let cancelled = false
    let resolvedAny = false
    setAcpModelsLoading(true)

    const applyCatalog = (catalog: ComposerAcpModelCatalog) => {
      if (cancelled || latestAcpKeyRef.current !== activeAcpKey) return
      const currentAcp = activeAcpRef.current
      const merged = mergeCatalogWithSelectedModel(
        catalog,
        currentAcp?.model ?? activeAcpModel,
        currentAcp?.configOptions ?? parsedOpts,
      )
      if (!merged) return
      resolvedAny = true
      setAcpModelsEntry({ key: activeAcpKey, catalog: merged })
      setAcpModelsLoading(false)
    }

    const tasks: Array<Promise<unknown>> = []
    if (allowInspector && agentId) {
      tasks.push(
        fetchSessionAcpModels(agentId).then((fromInspector) => {
          if (cancelled || latestAcpKeyRef.current !== activeAcpKey) return
          if (fromInspector?.availableModels.length || fromInspector?.configOptions?.length) {
            saveModelCatalog(activeAcpKey, fromInspector)
            applyCatalog(fromInspector)
          } else if (inspectorKey) {
            failedInspectorAtByKey.set(inspectorKey, Date.now())
          }
        }),
      )
    }
    if (allowProbe) {
      tasks.push(
        fetchPresetAcpModels(reqAcp).then((fromProbe) => {
          if (cancelled || latestAcpKeyRef.current !== activeAcpKey) return
          if (fromProbe?.availableModels.length || fromProbe?.configOptions?.length) {
            applyCatalog(fromProbe)
          }
        }),
      )
    }

    void Promise.all(tasks).finally(() => {
      if (cancelled || latestAcpKeyRef.current !== activeAcpKey) return
      if (!resolvedAny) {
        setAcpModelsEntry((prev) => (prev?.key === activeAcpKey ? prev : null))
      }
      setAcpModelsLoading(false)
    })

    return () => {
      cancelled = true
    }
  }, [activeAcpKey, activeAcpModel, activeAcpOptsKey, agentId, isAcp, modelOpen, serverMatchesActiveAcp])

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
  const rawFallbackModel = activeAcp?.configOptions?.model?.trim() || activeAcp?.model?.trim() || ''
  const acpModelName = isAcp
    ? modelOptLabel
      ? `${modelOptLabel}${thoughtOptLabel ? ` · ${thoughtOptLabel}` : ''}`
      : (acpModels?.availableModels.find((m) => m.modelId === (activeAcp?.model || acpModels.currentModelId))?.name ??
          (rawFallbackModel || acpModels?.currentModelId || ''))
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
