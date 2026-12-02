/** 租户级农场配置读写：直接存于当前空间 /tags 托管标签的 notes 元数据块中，零私有表、天然多租户共享。 */
import {
  createDefaultFarmConfig,
  FARMER_ROLE_META,
  type AutomationMode,
  type FarmConfig,
  type FarmerRole,
} from '../shared/types.ts'
import type { DatabaseLike } from './db-types.ts'
import { listWorkspaceTags } from './tags-bootstrap.ts'

const CONFIG_OPEN = '<!-- happy-farm:config'
const CONFIG_CLOSE = 'happy-farm:config -->'
const FARMER_ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function asMode(value: unknown, fallback: AutomationMode): AutomationMode {
  return value === 'manual' || value === 'semi-auto' || value === 'auto' ? value : fallback
}

function nonEmpty(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return text || fallback
}

export function normalizeFarmConfig(raw: unknown): FarmConfig {
  const base = createDefaultFarmConfig()
  if (!raw || typeof raw !== 'object') return base
  const input = raw as Partial<FarmConfig>

  const tagsIn = (input.tags ?? {}) as Partial<FarmConfig['tags']>
  const bugStatesIn = (tagsIn.bugStates ?? {}) as Partial<FarmConfig['tags']['bugStates']>
  const issueStatesIn = (tagsIn.issueStates ?? {}) as Partial<FarmConfig['tags']['issueStates']>

  const farmersIn = (input.farmers ?? {}) as Partial<Record<FarmerRole, Partial<FarmConfig['farmers'][FarmerRole]>>>
  const farmers = { ...base.farmers }
  for (const role of FARMER_ROLES) {
    const f = farmersIn[role]
    farmers[role] = {
      role,
      agentId: typeof f?.agentId === 'string' ? f.agentId.trim() : base.farmers[role].agentId,
      enabled: typeof f?.enabled === 'boolean' ? f.enabled : base.farmers[role].enabled,
      prompt: nonEmpty(f?.prompt, FARMER_ROLE_META[role].defaultPrompt),
    }
  }

  const safetyIn = (input.safety ?? {}) as Partial<FarmConfig['safety']>
  const projectIn = (input.project ?? {}) as Partial<FarmConfig['project']>
  const rawDefaultCol = typeof projectIn.defaultCollection === 'string' ? projectIn.defaultCollection.trim() : ''
  const defaultCollection = rawDefaultCol
    ? rawDefaultCol.startsWith('/')
      ? rawDefaultCol
      : `/${rawDefaultCol}`
    : base.project.defaultCollection
  const toolPlugins = Array.isArray(input.toolPlugins)
    ? [...new Set(input.toolPlugins.map((id) => String(id ?? '').trim()).filter(Boolean))]
    : base.toolPlugins

  return {
    v: 2,
    mode: asMode(input.mode, base.mode),
    project: {
      name: typeof projectIn.name === 'string' ? projectIn.name.trim() : base.project.name,
      cwd: typeof projectIn.cwd === 'string' ? projectIn.cwd.trim() : base.project.cwd,
      defaultCollection,
    },
    tags: {
      bugTagId: nonEmpty(tagsIn.bugTagId, base.tags.bugTagId),
      issueTagId: nonEmpty(tagsIn.issueTagId, base.tags.issueTagId),
      perfTagId: nonEmpty(tagsIn.perfTagId, base.tags.perfTagId),
      bugStates: {
        todo: nonEmpty(bugStatesIn.todo, base.tags.bugStates.todo),
        fixing: nonEmpty(bugStatesIn.fixing, base.tags.bugStates.fixing),
        verifying: nonEmpty(bugStatesIn.verifying, base.tags.bugStates.verifying),
        done: nonEmpty(bugStatesIn.done, base.tags.bugStates.done),
      },
      issueStates: {
        seed: nonEmpty(issueStatesIn.seed, base.tags.issueStates.seed),
        growing: nonEmpty(issueStatesIn.growing, base.tags.issueStates.growing),
        verifying: nonEmpty(issueStatesIn.verifying, base.tags.issueStates.verifying),
        ripe: nonEmpty(issueStatesIn.ripe, base.tags.issueStates.ripe),
      },
    },
    farmers,
    safety: {
      maxRetries: clampInt(safetyIn.maxRetries, base.safety.maxRetries, 1, 20),
      recordCooldownSec: clampInt(safetyIn.recordCooldownSec, base.safety.recordCooldownSec, 5, 86_400),
      scoutIntervalMin: clampInt(safetyIn.scoutIntervalMin, base.safety.scoutIntervalMin, 1, 1440),
      maxConcurrent: clampInt(safetyIn.maxConcurrent, base.safety.maxConcurrent, 1, 8),
    },
    toolPlugins,
  }
}

export function extractConfigFromNotes(notes: string): FarmConfig | null {
  const start = notes.indexOf(CONFIG_OPEN)
  if (start === -1) return null
  const end = notes.indexOf(CONFIG_CLOSE, start + CONFIG_OPEN.length)
  if (end === -1) return null
  const jsonText = notes.slice(start + CONFIG_OPEN.length, end).trim()
  if (!jsonText) return null
  try {
    return normalizeFarmConfig(JSON.parse(jsonText))
  } catch {
    return null
  }
}

export function embedConfigInNotes(existingNotes: string, config: FarmConfig): string {
  const block = `${CONFIG_OPEN}\n${JSON.stringify(config, null, 2)}\n${CONFIG_CLOSE}`
  const start = existingNotes.indexOf(CONFIG_OPEN)
  if (start !== -1) {
    const end = existingNotes.indexOf(CONFIG_CLOSE, start + CONFIG_OPEN.length)
    if (end !== -1) {
      return `${existingNotes.slice(0, start)}${block}${existingNotes.slice(end + CONFIG_CLOSE.length)}`
    }
  }
  const trimmed = existingNotes.trim()
  return trimmed ? `${trimmed}\n\n${block}` : block
}

async function readTagNotes(db: DatabaseLike, tagId: string, inlineNotes: string): Promise<string> {
  if (db.content) {
    try {
      const res = await db.content(`/tags/${tagId}`)
      if (typeof res?.value === 'string') return res.value
    } catch {
      /* fall back */
    }
  }
  return inlineNotes
}

async function writeTagNotes(db: DatabaseLike, tagId: string, notes: string): Promise<void> {
  if (db.writeContent) {
    await db.writeContent(`/tags/${tagId}`, notes)
    return
  }
  await db.update(`/tags/${tagId}`, { notes })
}

export async function loadFarmConfig(db: DatabaseLike): Promise<{ config: FarmConfig; carrierTagId: string | null }> {
  const tags = await listWorkspaceTags(db)
  // 优先检查 BUG / 首个托管标签的正文，避免无谓遍历过多无关标签
  const ordered = [
    ...tags.filter((t) => t.id === 'bug' || t.title.trim().toLowerCase() === 'bug'),
    ...tags.filter((t) => t.id !== 'bug' && t.title.trim().toLowerCase() !== 'bug'),
  ]
  for (const tag of ordered) {
    const notes = await readTagNotes(db, tag.id, tag.notes)
    const parsed = extractConfigFromNotes(notes)
    if (parsed) {
      return { config: parsed, carrierTagId: tag.id }
    }
  }
  const fallback = createDefaultFarmConfig()
  const bugMatch = tags.find((t) => t.id === fallback.tags.bugTagId || t.title.trim().toLowerCase() === 'bug')
  const issueMatch = tags.find((t) => t.id === fallback.tags.issueTagId || t.title.trim().toLowerCase() === 'issue')
  const perfMatch = tags.find((t) => t.id === fallback.tags.perfTagId || t.title.trim() === '性能测试')
  if (bugMatch) fallback.tags.bugTagId = bugMatch.id
  if (issueMatch) fallback.tags.issueTagId = issueMatch.id
  if (perfMatch) fallback.tags.perfTagId = perfMatch.id
  return { config: fallback, carrierTagId: bugMatch?.id ?? null }
}

export async function saveFarmConfig(db: DatabaseLike, config: FarmConfig): Promise<FarmConfig> {
  const normalized = normalizeFarmConfig(config)
  const tags = await listWorkspaceTags(db)
  let targetId = ''
  let targetNotes = ''
  for (const t of tags) {
    const notes = await readTagNotes(db, t.id, t.notes)
    if (extractConfigFromNotes(notes) !== null) {
      targetId = t.id
      targetNotes = notes
      break
    }
  }
  if (!targetId) {
    const picked = tags.find((t) => t.id === normalized.tags.bugTagId) ?? tags[0]
    if (!picked) return normalized
    targetId = picked.id
    targetNotes = await readTagNotes(db, picked.id, picked.notes)
  }
  const nextNotes = embedConfigInNotes(targetNotes, normalized)
  await writeTagNotes(db, targetId, nextNotes)
  return normalized
}
