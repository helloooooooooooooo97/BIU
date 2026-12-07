/** 租户级灵池配置读写：嵌入托管 #鱼获 超标签的 notes 元数据块，零私有数据库、天然多租户共享。 */
import {
  ANGLER_ROLE_PRESETS,
  createDefaultPondPluginConfig,
  createPondFromTemplate,
  FISH_TAG_TEMPLATE,
  ISLAND_DECOR_CATALOG,
  ISLAND_DECOR_SLOT_IDS,
  POND_TEMPLATES,
  type AnglerHatStyle,
  type BaitRecord,
  type IslandDecorPlacement,
  type PondAnglerConfig,
  type PondConfig,
  type PondFeedbackRecord,
  type PondPluginConfig,
  type PondSourceConfig,
  type PondTemplateKey,
  type SourceKind,
} from '../shared/types.ts'
import type { DatabaseLike } from './db-types.ts'
import { listWorkspaceTags } from './tags-bootstrap.ts'

const CONFIG_OPEN = '<!-- agent-pond:config'
const CONFIG_CLOSE = 'agent-pond:config -->'

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Number(num.toFixed(2))))
}

function nonEmpty(value: unknown, fallback: string): string {
  const s = typeof value === 'string' ? value.trim() : ''
  return s || fallback
}

function asTemplateKey(value: unknown): PondTemplateKey {
  if (value === 'requirement' || value === 'solution' || value === 'task' || value === 'custom') return value
  return 'custom'
}

function asSourceKind(value: unknown): SourceKind {
  const valid: SourceKind[] = ['web_search', 'rss_feed', 'github_repo', 'doc_collection', 'user_seed', 'upstream_pond']
  return valid.includes(value as SourceKind) ? (value as SourceKind) : 'web_search'
}

const VALID_HAT_STYLES: AnglerHatStyle[] = ['straw', 'bucket', 'goggles', 'captain']
const VALID_DECOR_IDS = new Set(ISLAND_DECOR_CATALOG.map((item) => item.id))
const VALID_SLOT_IDS = new Set<string>(ISLAND_DECOR_SLOT_IDS)

function normalizeAnglerEntry(
  raw: Partial<PondAnglerConfig> | undefined,
  fallback: PondAnglerConfig,
  idx: number,
): PondAnglerConfig {
  const preset = ANGLER_ROLE_PRESETS[idx % ANGLER_ROLE_PRESETS.length]
  const src = raw ?? fallback
  const hatStyle = VALID_HAT_STYLES.includes(src.hatStyle as AnglerHatStyle)
    ? (src.hatStyle as AnglerHatStyle)
    : (fallback.hatStyle ?? preset.hatStyle)
  const outfitColor =
    typeof src.outfitColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(src.outfitColor.trim())
      ? src.outfitColor.trim()
      : (fallback.outfitColor ?? preset.outfitColor)
  return {
    id: nonEmpty(src.id, idx === 0 ? fallback.id : `${fallback.id}-${idx + 1}`),
    name: nonEmpty(src.name, idx === 0 ? fallback.name : preset.name),
    persona: nonEmpty(src.persona, idx === 0 ? fallback.persona : preset.persona),
    agentId: typeof src.agentId === 'string' ? src.agentId.trim() : '',
    rodDepth:
      src.rodDepth === 'shallow' || src.rodDepth === 'standard' || src.rodDepth === 'deep'
        ? src.rodDepth
        : preset.rodDepth,
    autoMode: src.autoMode === 'interval' ? 'interval' : 'manual',
    intervalMinutes: clampInt(src.intervalMinutes, 60, 5, 1440),
    enabled: typeof src.enabled === 'boolean' ? src.enabled : true,
    activeBaitId: typeof src.activeBaitId === 'string' && src.activeBaitId.trim() ? src.activeBaitId.trim() : null,
    hatStyle,
    outfitColor,
  }
}

export function normalizePond(raw: Partial<PondConfig>, fallbackIdx = 0): PondConfig {
  const templateKey = asTemplateKey(raw.templateKey)
  const id = nonEmpty(raw.id, `pond-${fallbackIdx + 1}`)
  const base = createPondFromTemplate(id, nonEmpty(raw.name, POND_TEMPLATES[templateKey].label), templateKey)

  const sourcesRaw: unknown[] = Array.isArray(raw.sources) ? raw.sources : base.sources
  const sources: PondSourceConfig[] = sourcesRaw
    .filter((s): s is Partial<PondSourceConfig> => Boolean(s && typeof s === 'object'))
    .map((s, idx) => ({
      id: nonEmpty(s.id, `src-${id}-${idx + 1}`),
      kind: asSourceKind(s.kind),
      name: nonEmpty(s.name, '信息源'),
      target: typeof s.target === 'string' ? s.target.trim() : '',
      enabled: typeof s.enabled === 'boolean' ? s.enabled : true,
      weight: clampFloat(s.weight, 1.0, 0.1, 3.0),
    }))

  const wmIn = raw.waterMemory ?? base.waterMemory
  const rawAnglers =
    Array.isArray(raw.anglers) && raw.anglers.length > 0
      ? raw.anglers
      : raw.angler
        ? [raw.angler]
        : [base.angler]
  const seenAnglerIds = new Set<string>()
  const anglers: PondAnglerConfig[] = []
  for (let i = 0; i < rawAnglers.length && anglers.length < 4; i += 1) {
    const entry = normalizeAnglerEntry(rawAnglers[i], base.angler, i)
    if (seenAnglerIds.has(entry.id)) continue
    seenAnglerIds.add(entry.id)
    anglers.push(entry)
  }
  // 如果调用方显式更新了 raw.angler 且未传 raw.anglers，优先同步领衔钓手
  if (raw.angler && !raw.anglers) {
    anglers[0] = normalizeAnglerEntry(raw.angler, base.angler, 0)
  }
  const leadAngler = anglers[0] ?? normalizeAnglerEntry(base.angler, base.angler, 0)

  const seenSlots = new Set<string>()
  const decorations: IslandDecorPlacement[] = Array.isArray(raw.decorations)
    ? (raw.decorations as unknown[])
        .filter((d): d is Partial<IslandDecorPlacement> => Boolean(d && typeof d === 'object'))
        .map((d) => ({
          slotId: typeof d.slotId === 'string' ? d.slotId.trim() : '',
          itemId: typeof d.itemId === 'string' ? d.itemId.trim() : '',
          rotation: ((clampInt(d.rotation, 0, -16, 16) % 4) + 4) % 4,
        }))
        .filter((d) => {
          if (!VALID_SLOT_IDS.has(d.slotId) || !VALID_DECOR_IDS.has(d.itemId)) return false
          if (seenSlots.has(d.slotId)) return false
          seenSlots.add(d.slotId)
          return true
        })
    : []

  const subjectIn = (raw.subject ?? {}) as Partial<PondConfig['subject']>
  const mapPosIn = raw.mapPos
  const mapPos =
    mapPosIn && Number.isFinite(Number(mapPosIn.gx)) && Number.isFinite(Number(mapPosIn.gz))
      ? {
          gx: clampInt(mapPosIn.gx, 0, -6, 6),
          gz: clampInt(mapPosIn.gz, 0, -6, 6),
        }
      : undefined

  return {
    id,
    name: nonEmpty(raw.name, base.name),
    templateKey,
    description: typeof raw.description === 'string' ? raw.description.trim() : base.description,
    accentColor: nonEmpty(raw.accentColor, base.accentColor),
    mapPos,
    subject: {
      projectName: typeof subjectIn.projectName === 'string' ? subjectIn.projectName.trim() : '',
      projectPath: typeof subjectIn.projectPath === 'string' ? subjectIn.projectPath.trim() : '',
      topic: typeof subjectIn.topic === 'string' ? subjectIn.topic.trim() : '',
      targetUsers: typeof subjectIn.targetUsers === 'string' ? subjectIn.targetUsers.trim() : '',
    },
    maxPendingHooks: clampInt(raw.maxPendingHooks, base.maxPendingHooks, 1, 30),
    downstreamPondId: typeof raw.downstreamPondId === 'string' && raw.downstreamPondId.trim() ? raw.downstreamPondId.trim() : null,
    fishSpeciesOptions:
      Array.isArray(raw.fishSpeciesOptions) && raw.fishSpeciesOptions.length > 0
        ? [...new Set(raw.fishSpeciesOptions.map((x) => String(x ?? '').trim()).filter(Boolean))]
        : base.fishSpeciesOptions,
    schemaFields:
      Array.isArray(raw.schemaFields) && raw.schemaFields.length > 0
        ? raw.schemaFields
            .filter((f): f is { key: string; label: string; hint: string } => Boolean(f && typeof f === 'object' && f.key))
            .map((f) => ({
              key: String(f.key).trim(),
              label: nonEmpty(f.label, String(f.key)),
              hint: typeof f.hint === 'string' ? f.hint.trim() : '',
            }))
        : base.schemaFields,
    sources,
    waterMemory: {
      goal: nonEmpty(wmIn.goal, base.waterMemory.goal),
      constraints: Array.isArray(wmIn.constraints)
        ? wmIn.constraints.map((c) => String(c ?? '').trim()).filter(Boolean)
        : base.waterMemory.constraints,
      tasteProfile: typeof wmIn.tasteProfile === 'string' ? wmIn.tasteProfile.trim() : '',
      antiPatterns: Array.isArray(wmIn.antiPatterns)
        ? wmIn.antiPatterns
            .filter((a) => a && typeof a === 'object' && a.reasonTag)
            .slice(0, 20)
            .map((a) => ({
              reasonTag: String(a.reasonTag).trim(),
              summary: typeof a.summary === 'string' ? a.summary.trim() : '',
              hitCount: clampInt(a.hitCount, 1, 1, 9999),
            }))
        : [],
      lastEvolvedAt: typeof wmIn.lastEvolvedAt === 'number' ? wmIn.lastEvolvedAt : null,
    },
    angler: leadAngler,
    anglers,
    decorations,
    autoContinue: Boolean(raw.autoContinue),
    status: raw.status === 'paused' || raw.status === 'depleted' ? raw.status : 'active',
    noiseBlockedCount: clampInt(raw.noiseBlockedCount, 0, 0, 1_000_000),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : base.createdAt,
  }
}

export function normalizePondPluginConfig(raw: unknown): PondPluginConfig {
  const base = createDefaultPondPluginConfig()
  if (!raw || typeof raw !== 'object') return base
  const input = raw as Partial<PondPluginConfig>

  const ponds =
    Array.isArray(input.ponds) && input.ponds.length > 0
      ? input.ponds.map((p, idx) => normalizePond(p, idx))
      : base.ponds

  const baits: BaitRecord[] = Array.isArray(input.baits)
    ? (input.baits as unknown[])
        .filter((b): b is Partial<BaitRecord> => Boolean(b && typeof b === 'object'))
        .slice(0, 80)
        .map((b, idx) => ({
          id: nonEmpty(b.id, `bait-${idx + 1}`),
          pondId: typeof b.pondId === 'string' && b.pondId.trim() ? b.pondId.trim() : null,
          name: nonEmpty(b.name, '通用鱼饵'),
          kind: b.kind === 'seed_idea' || b.kind === 'fish_ref' ? b.kind : 'instruction',
          prompt: typeof b.prompt === 'string' ? b.prompt.trim() : '',
          sourceFishPath: typeof b.sourceFishPath === 'string' ? b.sourceFishPath.trim() : undefined,
          sourceFishTitle: typeof b.sourceFishTitle === 'string' ? b.sourceFishTitle.trim() : undefined,
          sourcePondId: typeof b.sourcePondId === 'string' ? b.sourcePondId.trim() : undefined,
          timesUsed: clampInt(b.timesUsed, 0, 0, 1_000_000),
          fishKept: clampInt(b.fishKept, 0, 0, 1_000_000),
          createdAt: typeof b.createdAt === 'number' ? b.createdAt : Date.now(),
        }))
    : base.baits

  const recentFeedback: PondFeedbackRecord[] = Array.isArray(input.recentFeedback)
    ? input.recentFeedback
        .filter((f): f is PondFeedbackRecord => Boolean(f && typeof f === 'object' && f.id && f.fishPath))
        .slice(0, 60)
    : []

  const rawCol = typeof input.defaultCollection === 'string' ? input.defaultCollection.trim() : ''
  const defaultCollection = rawCol ? (rawCol.startsWith('/') ? rawCol : `/${rawCol}`) : '/pages'

  return {
    v: 1,
    fishTagId: nonEmpty(input.fishTagId, base.fishTagId),
    defaultCollection,
    ponds,
    baits,
    recentFeedback,
  }
}

export function extractConfigFromNotes(notes: string): PondPluginConfig | null {
  const start = notes.indexOf(CONFIG_OPEN)
  if (start === -1) return null
  const end = notes.indexOf(CONFIG_CLOSE, start + CONFIG_OPEN.length)
  if (end === -1) return null
  const jsonText = notes.slice(start + CONFIG_OPEN.length, end).trim()
  if (!jsonText) return null
  try {
    return normalizePondPluginConfig(JSON.parse(jsonText))
  } catch {
    return null
  }
}

export function embedConfigInNotes(existingNotes: string, config: PondPluginConfig): string {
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
      /* fallback */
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

export async function loadPondConfig(db: DatabaseLike): Promise<{ config: PondPluginConfig; carrierTagId: string | null }> {
  const tags = await listWorkspaceTags(db)
  const ordered = [
    ...tags.filter((t) => t.id === FISH_TAG_TEMPLATE.preferredId || t.title.trim() === FISH_TAG_TEMPLATE.defaultTitle),
    ...tags.filter((t) => t.id !== FISH_TAG_TEMPLATE.preferredId && t.title.trim() !== FISH_TAG_TEMPLATE.defaultTitle),
  ]
  for (const tag of ordered) {
    const notes = await readTagNotes(db, tag.id, tag.notes)
    const parsed = extractConfigFromNotes(notes)
    if (parsed) {
      if (!parsed.fishTagId) parsed.fishTagId = tag.id
      return { config: parsed, carrierTagId: tag.id }
    }
  }
  const fallback = createDefaultPondPluginConfig()
  const fishMatch = tags.find(
    (t) => t.id === fallback.fishTagId || t.id === FISH_TAG_TEMPLATE.preferredId || t.title.trim() === FISH_TAG_TEMPLATE.defaultTitle,
  )
  if (fishMatch) fallback.fishTagId = fishMatch.id
  return { config: fallback, carrierTagId: fishMatch?.id ?? null }
}

export async function savePondConfig(db: DatabaseLike, config: PondPluginConfig): Promise<PondPluginConfig> {
  const normalized = normalizePondPluginConfig(config)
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
    const picked =
      tags.find((t) => t.id === normalized.fishTagId) ??
      tags.find((t) => t.title.trim() === FISH_TAG_TEMPLATE.defaultTitle) ??
      tags[0]
    if (!picked) return normalized
    targetId = picked.id
    targetNotes = await readTagNotes(db, picked.id, picked.notes)
  }
  const nextNotes = embedConfigInNotes(targetNotes, normalized)
  await writeTagNotes(db, targetId, nextNotes)
  return normalized
}
