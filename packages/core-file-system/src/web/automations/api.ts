import { apiFetch } from '@biu/web-client/api-client'
import type {
  AutomationAction,
  AutomationConditionMode,
  AutomationRuleView,
  AutomationRunView,
  AutomationScope,
  AutomationStatus,
  AutomationTrigger,
} from '@biu/type-file-system'
import { AUTOMATIONS_COLLECTION_PATH } from '../../paths.ts'
import { emitFsdbChangeWithMeta } from '../fsdb-events.ts'

export const FSDB_AUTOMATIONS_CHANGE_EVENT = 'biu:fsdb-automations-change'

export function emitAutomationsChanged(collectionPath?: string) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(FSDB_AUTOMATIONS_CHANGE_EVENT, { detail: { collectionPath } }))
  emitFsdbChangeWithMeta({ scope: 'records', path: AUTOMATIONS_COLLECTION_PATH })
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const text = await res.text()
  let parsed: Record<string, unknown> = {}
  if (text.trim()) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      parsed = { error: text }
    }
  }
  if (!res.ok) {
    throw new Error(typeof parsed.error === 'string' && parsed.error ? parsed.error : `HTTP ${res.status}`)
  }
  return parsed as T
}

export async function fetchAutomations(collectionPath: string): Promise<{
  automations: AutomationRuleView[]
  canCreateWorkspaceRule: boolean
}> {
  const url = `/api/db/automations?collection=${encodeURIComponent(collectionPath)}`
  const res = await apiFetch(url)
  return parseJsonOrThrow(res)
}

export type SaveAutomationPayload = {
  collectionPath: string
  name: string
  description?: string
  scope?: AutomationScope
  status?: AutomationStatus
  conditionMode?: AutomationConditionMode
  scopeViewId?: string
  trigger: AutomationTrigger
  conditionTree?: Record<string, unknown>
  actions: AutomationAction[]
  cooldownSec?: number
}

export async function createAutomation(payload: SaveAutomationPayload): Promise<AutomationRuleView> {
  const res = await apiFetch('/api/db/automations', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = await parseJsonOrThrow<{ automation: AutomationRuleView }>(res)
  emitAutomationsChanged(payload.collectionPath)
  return data.automation
}

export async function updateAutomation(
  id: string,
  patch: Partial<SaveAutomationPayload>,
  collectionPath?: string,
): Promise<AutomationRuleView> {
  const res = await apiFetch(`/api/db/automations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  const data = await parseJsonOrThrow<{ automation: AutomationRuleView }>(res)
  emitAutomationsChanged(collectionPath ?? data.automation.collectionPath)
  return data.automation
}

export async function deleteAutomation(id: string, collectionPath?: string): Promise<void> {
  const res = await apiFetch(`/api/db/automations/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
  await parseJsonOrThrow(res)
  emitAutomationsChanged(collectionPath)
}

export async function testAutomation(
  id: string,
  opts?: { recordId?: string; samplePayload?: Record<string, unknown>; dryRun?: boolean },
): Promise<AutomationRunView | null> {
  const res = await apiFetch(`/api/db/automations/${encodeURIComponent(id)}/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(opts ?? { dryRun: true }),
  })
  const data = await parseJsonOrThrow<{ run: AutomationRunView | null }>(res)
  return data.run
}

export async function rotateAutomationWebhook(
  id: string,
  opts?: { rotateToken?: boolean; rotateSecret?: boolean },
): Promise<AutomationRuleView> {
  const res = await apiFetch(`/api/db/automations/${encodeURIComponent(id)}/webhook/rotate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(opts ?? { rotateToken: true, rotateSecret: true }),
  })
  const data = await parseJsonOrThrow<{ automation: AutomationRuleView }>(res)
  emitAutomationsChanged(data.automation.collectionPath)
  return data.automation
}

export async function fetchAutomationRuns(
  id: string,
  opts?: { limit?: number; status?: string },
): Promise<AutomationRunView[]> {
  const q = new URLSearchParams()
  if (opts?.limit) q.set('limit', String(opts.limit))
  if (opts?.status && opts.status !== 'all') q.set('status', opts.status)
  const suffix = q.toString() ? `?${q.toString()}` : ''
  const res = await apiFetch(`/api/db/automations/${encodeURIComponent(id)}/runs${suffix}`)
  const data = await parseJsonOrThrow<{ runs: AutomationRunView[] }>(res)
  return data.runs ?? []
}

export async function replayAutomationRun(id: string, runId: string): Promise<AutomationRunView | null> {
  const res = await apiFetch(
    `/api/db/automations/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/replay`,
    { method: 'POST' },
  )
  const data = await parseJsonOrThrow<{ run: AutomationRunView | null }>(res)
  return data.run
}

export type AgentOptionItem = {
  id: string
  title: string
  emoji?: string
  mascot?: { shape: string; color: string; eye?: number }
}
export type AgentTemplateOption = { ref: string; label: string; emoji?: string }

function parseAgentMascot(item: Record<string, unknown>): AgentOptionItem['mascot'] {
  const direct =
    item.mascot && typeof item.mascot === 'object' && !Array.isArray(item.mascot)
      ? (item.mascot as { shape?: unknown; color?: unknown; eye?: unknown })
      : undefined
  const shape =
    typeof direct?.shape === 'string'
      ? direct.shape
      : typeof item.mascotShape === 'string'
        ? item.mascotShape
        : ''
  const color =
    typeof direct?.color === 'string'
      ? direct.color
      : typeof item.mascotColor === 'string'
        ? item.mascotColor
        : ''
  if (!shape || !color) return undefined
  const eyeRaw = direct?.eye ?? item.mascotEye
  const eye = typeof eyeRaw === 'number' ? eyeRaw : undefined
  return { shape, color, ...(eye !== undefined ? { eye } : {}) }
}

export async function fetchAgentOptions(): Promise<AgentOptionItem[]> {
  try {
    const res = await apiFetch('/api/db/list?path=%2Fagents&limit=50')
    if (!res.ok) return []
    const data = (await res.json()) as { items?: Array<Record<string, unknown>> }
    return (data.items ?? [])
      .filter((item) => Boolean(item?.id))
      .map((item) => {
        const id = String(item.id)
        const title = String(item.title || id)
        const emoji = typeof item.emoji === 'string' ? item.emoji.trim() : ''
        const mascot = parseAgentMascot(item)
        return {
          id,
          title,
          ...(emoji ? { emoji } : {}),
          ...(mascot ? { mascot } : {}),
        }
      })
  } catch {
    return []
  }
}

export async function fetchAgentTemplateOptions(): Promise<AgentTemplateOption[]> {
  const builtins: AgentTemplateOption[] = [
    { ref: 'standard', label: 'Standard (默认)' },
    { ref: 'plan', label: 'Plan (只读规划)' },
    { ref: 'file', label: 'File (文件整理)' },
    { ref: 'minimal', label: 'Minimal (极简)' },
  ]
  try {
    const res = await apiFetch('/api/db/saved-views?path=%2Fagents')
    if (!res.ok) return builtins
    const data = (await res.json()) as {
      views?: Array<{
        id?: string
        name?: string
        recordTemplates?: Array<{ id?: string; name?: string; emoji?: string }>
      }>
    }
    const custom: AgentTemplateOption[] = []
    for (const view of data.views ?? []) {
      if (!view?.id || !Array.isArray(view.recordTemplates)) continue
      for (const tpl of view.recordTemplates) {
        if (!tpl?.id || !tpl?.name) continue
        custom.push({
          ref: `${view.id}::${tpl.id}`,
          label: `${tpl.name} (${view.name || view.id})`,
          ...(tpl.emoji ? { emoji: tpl.emoji } : {}),
        })
      }
    }
    return [...custom, ...builtins]
  } catch {
    return builtins
  }
}
