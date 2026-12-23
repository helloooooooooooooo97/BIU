import { emitAppEvent } from '@biu/web-client/app-events'
import {
  getAgentStatusesSnapshot,
  subscribeAgentStatuses,
  switchAgentEngine,
} from '@biu/web-client/agent-status'
import { callApiResult } from '@biu/web-client/typed-api'
import { CONFIG_CONTRACTS, SESSION_CONTRACTS } from '@biu/types/api-contracts'
import type {
  AcpPresetAuthStatus,
  AgentEngineSpec,
  SessionAcpConfig,
  SessionRuntime,
  SwitchEngineRequest,
} from '@biu/types/session'
import type { ApprovalMode, SessionListItem, SessionViewService } from '@biu/web-session-view'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'

export interface ComposerAcpPreset {
  id: string
  label: string
  shortLabel?: string
  command: string
  args: string[]
  commandLine: string
  note: string
  available: boolean
  installed?: boolean
  authenticated?: boolean
  status?: AcpPresetAuthStatus
  authStatus?: AcpPresetAuthStatus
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

/**
 * 兜底预设模型目录：当本地 CLI 尚未登录/未完成探测/未在 session/new 中上报模型列表时，
 * 依然立即可选常用模型，避免出现“当前 CLI 未上报可选子模型”的空白状态；
 * 一旦真实 CLI 探测成功，服务端磁盘缓存与浏览器 localStorage 会立即覆盖并持久化真实列表。
 */
const ACP_PRESET_FALLBACK_CATALOGS: Record<string, ComposerAcpModelCatalog> = {
  gemini: {
    currentModelId: 'gemini-2.5-pro',
    availableModels: [
      { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { modelId: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      { modelId: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash-Lite' },
      { modelId: 'auto', name: 'Auto' },
    ],
  },
  'claude-code': {
    currentModelId: 'default',
    availableModels: [
      { modelId: 'default', name: 'Default (recommended)' },
      { modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { modelId: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { modelId: 'sonnet', name: 'Claude Sonnet' },
      { modelId: 'opus', name: 'Claude Opus' },
      { modelId: 'haiku', name: 'Claude Haiku' },
    ],
  },
  codex: {
    currentModelId: 'gpt-6.3-astra',
    availableModels: [
      { modelId: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
      { modelId: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
      { modelId: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
      { modelId: 'gpt-5.4', name: 'GPT-5.4' },
      { modelId: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
      { modelId: 'o4-mini', name: 'o4-mini' },
      { modelId: 'o3', name: 'o3' },
    ],
  },
  cursor: {
    currentModelId: 'auto',
    availableModels: [
      { modelId: 'auto', name: 'Auto' },
      { modelId: 'claude-4-sonnet', name: 'Claude 4 Sonnet' },
      { modelId: 'claude-4-opus', name: 'Claude 4 Opus' },
      { modelId: 'gpt-5', name: 'GPT-5' },
      { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    ],
  },
  agy: {
    availableModels: [],
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
          { value: 'gemini-4-helium', name: 'Gemini Helium' },
          { value: 'gemini-4-hydrogen', name: 'Gemini Hydrogen' },
          { value: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
          { value: 'orchestrator-carbon', name: 'Orchestrator (Carbon)' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept_edits', name: 'Accept Edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ],
  },
  opencode: {
    currentModelId: 'default',
    availableModels: [{ modelId: 'default', name: 'Default' }],
  },
}

function resolveFallbackPresetId(acp: SessionAcpConfig | null | undefined): string {
  if (!acp?.command) return ''
  const preset = acp.preset?.trim().toLowerCase()
  if (preset && ACP_PRESET_FALLBACK_CATALOGS[preset]) return preset
  const base = acp.command.trim().split(/[\\/]/).pop()?.toLowerCase() ?? ''
  const joined = `${base} ${(acp.args ?? []).join(' ')}`.toLowerCase()
  if (base === 'gemini' || joined.includes('gemini-cli')) return 'gemini'
  if (joined.includes('claude-code-acp') || base === 'claude') return 'claude-code'
  if (joined.includes('codex-acp') || base === 'codex') return 'codex'
  if (base === 'cursor-agent' || (base === 'agent' && /\bacp\b/.test(joined))) return 'cursor'
  if (base === 'agy' || base === 'antigravity') return 'agy'
  if (base === 'opencode') return 'opencode'
  return ''
}

function getPresetFallbackCatalog(acp: SessionAcpConfig | null | undefined): ComposerAcpModelCatalog | null {
  const presetId = resolveFallbackPresetId(acp)
  if (!presetId) return null
  return ACP_PRESET_FALLBACK_CATALOGS[presetId] ?? null
}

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

function isValidAcpAuthStatus(value: unknown): value is AcpPresetAuthStatus {
  return value === 'ready' || value === 'unauthenticated' || value === 'not_installed'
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
    const status = isValidAcpAuthStatus(obj.status)
      ? obj.status
      : isValidAcpAuthStatus(obj.authStatus)
        ? obj.authStatus
        : undefined
    const authStatus = isValidAcpAuthStatus(obj.authStatus) ? obj.authStatus : status
    out.push({
      id: obj.id,
      label: obj.label,
      ...(typeof obj.shortLabel === 'string' ? { shortLabel: obj.shortLabel } : {}),
      command: obj.command,
      args,
      commandLine: typeof obj.commandLine === 'string' ? obj.commandLine : [obj.command, ...args].join(' '),
      note: typeof obj.note === 'string' ? obj.note : '',
      available: Boolean(obj.available),
      ...(typeof obj.installed === 'boolean' ? { installed: obj.installed } : {}),
      ...(typeof obj.authenticated === 'boolean' ? { authenticated: obj.authenticated } : {}),
      ...(status ? { status } : {}),
      ...(authStatus ? { authStatus } : {}),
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

function markPresetAuthenticatedInCache(acp: SessionAcpConfig): void {
  if (!cachedPresets?.presets.length) return
  let changed = false
  const nextPresets = cachedPresets.presets.map((preset) => {
    const match = acp.preset
      ? preset.id === acp.preset
      : preset.command === acp.command &&
        JSON.stringify(preset.args ?? []) === JSON.stringify(acp.args ?? [])
    if (!match) return preset
    const currentStatus = preset.status ?? preset.authStatus
    if (currentStatus !== 'unauthenticated' && preset.authenticated !== false) return preset
    if (preset.installed === false || preset.installedNative === false) return preset
    changed = true
    return {
      ...preset,
      authenticated: true,
      status: 'ready' as const,
      authStatus: 'ready' as const,
    }
  })
  if (changed) {
    // Mark cache stale so next menu open also re-verifies with the host.
    persistPresetsSnapshot({ ...cachedPresets, presets: nextPresets }, 0)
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
        markPresetAuthenticatedInCache(acp)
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

async function runSwitchAgentEngine(agentId: string, req: SwitchEngineRequest): Promise<boolean> {
  try {
    await switchAgentEngine(agentId, req)
    return true
  } catch {
    return false
  }
}

export function terminalCliDisplayLabel(cliId?: string | null): string {
  const normalized = String(cliId ?? '').trim().toLowerCase()
  switch (normalized) {
    case 'agy':
    case 'antigravity':
      return 'Antigravity CLI'
    case 'claude-code':
    case 'claude':
      return 'Claude Code'
    case 'codex':
      return 'Codex CLI'
    case 'gemini':
      return 'Gemini CLI'
    case 'cursor':
    case 'cursor-agent':
      return 'Cursor CLI'
    case 'opencode':
      return 'OpenCode'
    default:
      return String(cliId ?? '').trim() || 'CLI'
  }
}

const APPROVAL_MODE_CYCLE: readonly ApprovalMode[] = ['hold', 'accept-edits', 'auto']

export function nextApprovalMode(current: ApprovalMode): ApprovalMode {
  const idx = APPROVAL_MODE_CYCLE.indexOf(current)
  return APPROVAL_MODE_CYCLE[(idx + 1) % APPROVAL_MODE_CYCLE.length]!
}

async function postApprovalMode(mode: ApprovalMode): Promise<ApprovalMode | null> {
  try {
    const res = await callApiResult(SESSION_CONTRACTS.setApprovalMode, { body: { mode } })
    if (!res.ok) return null
    if (res.data?.mode === 'hold' || res.data?.mode === 'accept-edits') return res.data.mode
    return 'auto'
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

export function resolveAcpTriggerPreview(acp: SessionAcpConfig | null | undefined): string {
  if (!acp?.command) return ''
  hydrateFromStorage()
  const key = acpModelCacheKey(acp)
  const catalog = mergeCatalogWithSelectedModel(
    cachedModelsByKey.get(key) ?? getPresetFallbackCatalog(acp),
    acp.model,
    acp.configOptions,
  )
  const configOptions = catalog?.configOptions ?? []
  const modelOpt = configOptions.find((o) => o.id === 'model' || o.category === 'model')
  const thoughtOpt = configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level')
  const modelOptVal = modelOpt ? acp.configOptions?.[modelOpt.id] || modelOpt.currentValue || '' : ''
  const modelOptLabel = modelOpt
    ? (modelOpt.options.find((c) => c.value === modelOptVal)?.name ?? modelOptVal)
    : ''
  const thoughtOptVal = thoughtOpt ? acp.configOptions?.[thoughtOpt.id] || thoughtOpt.currentValue || '' : ''
  const thoughtOptLabel = thoughtOpt
    ? (thoughtOpt.options.find((c) => c.value === thoughtOptVal)?.name ?? thoughtOptVal)
    : ''
  const modelName = modelOptLabel
    ? `${modelOptLabel}${thoughtOptLabel ? ` · ${thoughtOptLabel}` : ''}`
    : (catalog?.availableModels.find((m) => m.modelId === (acp.model || catalog.currentModelId))?.name ??
        acp.configOptions?.model ??
        acp.model ??
        catalog?.currentModelId ??
        '')
  if (modelName) return modelName
  const fullLabel = acpPresetShortName(acp, cachedPresets?.presets ?? [])
  return fullLabel.replace(/\s+CLI$/i, '') || fullLabel
}

function sameEngineSpec(a: AgentEngineSpec | null, b: AgentEngineSpec | null): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'acp' && b.kind === 'acp') {
    const aa = a.acp
    const ba = b.acp
    if (aa === ba) return true
    if (!aa || !ba) return false
    if (
      (aa.preset ?? '') !== (ba.preset ?? '') ||
      aa.command !== ba.command ||
      (aa.model ?? '') !== (ba.model ?? '')
    ) {
      return false
    }
    const aArgs = aa.args ?? []
    const bArgs = ba.args ?? []
    if (aArgs.length !== bArgs.length) return false
    for (let i = 0; i < aArgs.length; i += 1) {
      if (aArgs[i] !== bArgs[i]) return false
    }
    const aOpts = aa.configOptions
    const bOpts = ba.configOptions
    const aKeys = aOpts ? Object.keys(aOpts) : []
    const bKeys = bOpts ? Object.keys(bOpts) : []
    if (aKeys.length !== bKeys.length) return false
    for (let i = 0; i < aKeys.length; i += 1) {
      const k = aKeys[i]!
      if (aOpts![k] !== bOpts?.[k]) return false
    }
    return true
  }
  if (a.kind === 'terminal-cli' && b.kind === 'terminal-cli') {
    return (
      a.terminal?.cliId === b.terminal?.cliId &&
      a.terminal?.terminalSessionId === b.terminal?.terminalSessionId &&
      a.terminal?.fallbackKind === b.terminal?.fallbackKind
    )
  }
  return true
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
  const mutationSeqRef = useRef(0)
  const patchChainRef = useRef<Promise<void>>(Promise.resolve())
  const storeEngineRef = useRef<AgentEngineSpec | null>(null)
  const storeEngine = useSyncExternalStore(
    subscribeAgentStatuses,
    () => {
      const next = agentId ? getAgentStatusesSnapshot().get(agentId)?.engine ?? null : null
      if (sameEngineSpec(storeEngineRef.current, next)) return storeEngineRef.current
      storeEngineRef.current = next
      return next
    },
    () => null,
  )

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

  const serverRuntime: SessionRuntime =
    storeEngine?.kind === 'acp'
      ? 'acp'
      : storeEngine?.kind === 'terminal-cli'
        ? (storeEngine.terminal?.fallbackKind ?? (activeSession?.runtime === 'acp' ? 'acp' : 'native'))
        : storeEngine?.kind === 'native'
          ? 'native'
          : activeSession?.runtime === 'acp'
            ? 'acp'
            : 'native'
  const serverAcp: SessionAcpConfig | null =
    serverRuntime === 'acp' ? (storeEngine?.acp ?? activeSession?.acp ?? null) : null
  const effectiveRuntime: SessionRuntime =
    optimistic && optimistic.agentId === agentId ? optimistic.runtime : serverRuntime
  const activeAcp: SessionAcpConfig | null =
    effectiveRuntime === 'acp'
      ? (optimistic && optimistic.agentId === agentId ? (optimistic.acp ?? null) : serverAcp)
      : null
  const isAcp = effectiveRuntime === 'acp' && Boolean(activeAcp?.command)

  // 当权威状态同步完成后清理本地乐观态
  useEffect(() => {
    if (!optimistic || optimistic.agentId !== agentId) return
    const serverPreset = serverAcp?.preset ?? ''
    const serverCmd = serverAcp?.command ?? ''
    const serverArgs = JSON.stringify(serverAcp?.args ?? [])
    const serverModel = serverAcp?.model ?? ''
    const serverOpts = JSON.stringify(serverAcp?.configOptions ?? {})
    const optPreset = optimistic.acp?.preset ?? ''
    const optCmd = optimistic.acp?.command ?? ''
    const optArgs = JSON.stringify(optimistic.acp?.args ?? [])
    const optModel = optimistic.acp?.model ?? ''
    const optOpts = JSON.stringify(optimistic.acp?.configOptions ?? {})
    if (
      serverRuntime === optimistic.runtime &&
      (optimistic.runtime === 'native' ||
        (serverPreset === optPreset &&
          serverCmd === optCmd &&
          serverArgs === optArgs &&
          serverModel === optModel &&
          serverOpts === optOpts))
    ) {
      setOptimistic(null)
    }
  }, [
    agentId,
    optimistic,
    serverAcp?.args,
    serverAcp?.command,
    serverAcp?.configOptions,
    serverAcp?.model,
    serverAcp?.preset,
    serverRuntime,
  ])

  const activeAcpKey = isAcp && activeAcp ? acpModelCacheKey(activeAcp) : ''
  const activeAcpModel = activeAcp?.model ?? ''
  const activeAcpOptsKey = JSON.stringify(activeAcp?.configOptions ?? {})
  activeAcpRef.current = activeAcp
  latestAcpKeyRef.current = activeAcpKey

  const liveCatalog =
    activeAcpKey && acpModelsEntry?.key === activeAcpKey
      ? acpModelsEntry.catalog
      : activeAcpKey && cachedModelsByKey.has(activeAcpKey)
        ? (cachedModelsByKey.get(activeAcpKey) ?? null)
        : null
  const fallbackCatalog = !liveCatalog && isAcp ? getPresetFallbackCatalog(activeAcp) : null
  const acpModels = mergeCatalogWithSelectedModel(
    liveCatalog ?? fallbackCatalog,
    activeAcpModel,
    activeAcp?.configOptions,
  )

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

  function enqueueSwitch(
    seq: number,
    targetId: string,
    req: SwitchEngineRequest,
  ): Promise<boolean> {
    const task = patchChainRef.current
      .catch(() => undefined)
      .then(async () => {
        const ok = await runSwitchAgentEngine(targetId, req)
        if (mutationSeqRef.current !== seq) return ok
        if (ok) {
          emitAppEvent('fsdb:change', { scope: 'records', path: '/agents', source: 'session-realtime' })
          await sessionView?.refreshSessions({ refresh: true })
        } else {
          setOptimistic(null)
          await sessionView?.refreshSessions({ refresh: true })
        }
        return ok
      })
    patchChainRef.current = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  async function selectAcpPreset(preset: ComposerAcpPreset): Promise<boolean> {
    const cur = activeAcpRef.current ?? activeAcp
    if (
      isAcp &&
      storeEngine?.kind !== 'terminal-cli' &&
      cur &&
      cur.command.trim() === preset.command.trim() &&
      JSON.stringify(cur.args ?? []) === JSON.stringify(preset.args)
    ) {
      return true
    }
    let targetId = agentId
    if (!targetId) {
      if (acpBusy) return false
      setAcpBusy(true)
      targetId = await ensureSession()
      setAcpBusy(false)
      if (!targetId) return false
    }
    const seq = ++mutationSeqRef.current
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
    return enqueueSwitch(seq, targetId, {
      kind: 'acp',
      acp: { preset: preset.id, command: preset.command, args: [...preset.args] },
    })
  }

  async function selectAcpSubModel(modelId: string): Promise<boolean> {
    const baseAcp = activeAcpRef.current ?? activeAcp
    if (!agentId || !baseAcp) return false
    const seq = ++mutationSeqRef.current
    const trimmed = modelId.trim()
    const nextAcp: SessionAcpConfig = {
      ...baseAcp,
      ...(trimmed ? { model: trimmed } : {}),
    }
    if (!trimmed) delete nextAcp.model
    const key = acpModelCacheKey(nextAcp)
    activeAcpRef.current = nextAcp
    latestAcpKeyRef.current = key
    setOptimistic({ agentId, runtime: 'acp', acp: nextAcp })
    setAcpModelsEntry((prev) =>
      prev && prev.key === key
        ? { key, catalog: { ...prev.catalog, currentModelId: trimmed || undefined } }
        : prev,
    )
    return enqueueSwitch(seq, agentId, {
      kind: 'acp',
      acp: { ...nextAcp },
    })
  }

  async function selectAcpConfigOption(configId: string, value: string): Promise<boolean> {
    const baseAcp = activeAcpRef.current ?? activeAcp
    if (!agentId || !baseAcp) return false
    const cid = configId.trim()
    const val = value.trim()
    if (!cid || !val) return false
    const seq = ++mutationSeqRef.current
    const nextConfigOptions = { ...(baseAcp.configOptions ?? {}), [cid]: val }
    const nextAcp: SessionAcpConfig = {
      ...baseAcp,
      configOptions: nextConfigOptions,
    }
    if (cid === 'model') delete nextAcp.model
    const key = acpModelCacheKey(nextAcp)
    activeAcpRef.current = nextAcp
    latestAcpKeyRef.current = key
    setOptimistic({ agentId, runtime: 'acp', acp: nextAcp })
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
    return enqueueSwitch(seq, agentId, {
      kind: 'acp',
      acp: { ...nextAcp },
    })
  }

  async function switchToNative(): Promise<boolean> {
    if (!isAcp && storeEngine?.kind !== 'terminal-cli') return true
    if (!agentId) return true
    const seq = ++mutationSeqRef.current
    activeAcpRef.current = null
    latestAcpKeyRef.current = ''
    setOptimistic({ agentId, runtime: 'native' })
    setAcpModelsEntry(null)
    return enqueueSwitch(seq, agentId, { kind: 'native' })
  }

  async function toggleApprovalMode(explicitMode?: ApprovalMode): Promise<void> {
    const nextMode: ApprovalMode = explicitMode ?? nextApprovalMode(approvalMode)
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
